//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-content> — the pinboard's bottom band: the active pin's toolbar, and
 * below it the body its item type fills. Only the active pin is mounted; the rest
 * are tabs and nothing more.
 *
 * The host owns everything around the body — the title, the toolbar controls, the
 * loading and error shells, the placeholder for a pin whose extension has gone
 * away. An item type that throws is shown in its own place rather than taking the
 * board down with it, and the error text it threw is shown as it stands. Its
 * actions are words and behaviour only: it says `Open`, the host decides that is a
 * button and that the other three go behind the `⋯`.
 *
 * Scroll position is remembered per pin for as long as this viewer has the board,
 * so switching tabs and coming back doesn't lose your place. It is deliberately
 * viewer-local and never leaves this element.
 * @module components/pinboard-content
 */

import { createPinSight } from '../services/pin-visibility.js';
import { registerUnsavedWork } from '../services/unsaved-work.js';
import JugglerElement from './juggler-element.js';
import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import pinboardStore from '../services/pinboard-store.js';
import pinboardView from '../services/pinboard-view.js';
import { createExtensionServices, findToolAction, registerServicesView, taskInventory } from '../services/extension-services.js';
import { shellStopProcess } from '../services/ops-api.js';
import { presentPopup } from '../utils/popup-surface.js';
import { applyMenuRoles, attachMenuKeyboard } from '../utils/menu-roles.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';
import { itemField } from '../../sdk/lib/message.js';
import { formatDisplayPath } from '../../sdk/lib/context-item-utils.js';
import { createFileActions } from '../utils/properties-panel-helpers.js';
import { insertAtCaret } from './composer-paste-tokens.js';
import findBar from './find-bar.js';
import { BACK_SVG, CHECK_SVG, FORWARD_SVG, REFRESH_SVG, TEXT_DECREASE_SVG, TEXT_INCREASE_SVG } from '../utils/icons.js';
import { PINBOARD_BODY_ID } from './pinboard-tabbar.js';
import { whenTabShown } from './conversation-tab.js';
import { raiseThisWindow } from '../../sdk/lib/window-control.js';
import { conversationTabFor } from './conversation-bar.js';
import { capabilityLabel } from '../utils/capability-label.js';
import { pinTypeLook } from '../services/pin-look.js';
import { buildPickerCards } from './pinboard-add-picker.js';
import { t } from '../../sdk/lib/i18n.js';
import { openWorkspaceCreate } from './workspace-create-dialog.js';
import { carryOutWorkspaceFinish } from './workspace-finish-dialog.js';
import { draftInto } from '../services/composer-draft.js';
import { spotlightElement } from '../services/spotlight.js';

/** @typedef {import('../services/pinboard-store.js').Pin} Pin */
/** @typedef {import('../services/composer-draft.js').DraftBox} DraftBox */
/** @typedef {import('../services/composer-draft.js').DraftRefusal} DraftRefusal */
/** @typedef {import('juggler/pinboard-item-type').PinActiveContext} PinActiveContext */
/** @typedef {import('juggler/pinboard-item-type').PinAction} PinAction */

/**
 * The glyphs an item type may ask for by name in a `PinAction`. An action naming
 * anything else is drawn as words, so a pin from an extension written against a
 * later Juggler loses its picture rather than its control.
 * @type {Record<string, string>}
 */
const ACTION_ICONS = {
  back: BACK_SVG,
  forward: FORWARD_SVG,
  refresh: REFRESH_SVG,
  'text-smaller': TEXT_DECREASE_SVG,
  'text-larger': TEXT_INCREASE_SVG,
};

/**
 * The first line of text, trimmed and capped where it must fit on a dialog's
 * line.
 * @param {string} text - A label or command line.
 * @returns {string} Its first line.
 */
function firstLine(text) {
  const line = (text.split('\n', 1)[0] ?? '').trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * What a task is called where a person is shown it: its label, else its
 * command's first line.
 * @param {import('../services/ops-api.js').ProcessInfo} task - The task.
 * @returns {string} Its name.
 */
function taskName(task) {
  return firstLine(task.label || '') || firstLine(task.command || '') || task.id;
}

/**
 * The line under a pin's title while held tasks of its are running, or ''.
 * @param {import('../services/ops-api.js').ProcessInfo[]} held - Its held tasks.
 * @returns {string} The line.
 */
function runningLine(held) {
  const only = held.length === 1 ? held[0] : null;
  if (only) return t('Running {command}', { command: taskName(only) });
  return held.length ? t('{n, plural, one {# task running} other {# tasks running}}', { n: held.length }) : '';
}

/**
 * How long a pin's news may wait when frames are not coming.
 *
 * The coalescing wait is a frame, because a frame is how often a change can
 * possibly be seen. But a hidden or occluded WebView is not served frames at
 * all — on macOS an unpainted window's callbacks simply stop — and a board that
 * waited for one would stop updating and never say why. So the frame races a
 * timer, and whichever arrives first delivers: a painting window coalesces to
 * its refresh rate, and one that is not painting still keeps up, ten times a
 * second, with the burst collapsed all the same.
 */
const NOTIFY_FALLBACK_MS = 100;

/**
 * How far the arrow keys scroll a pin, in pixels. Roughly three lines: the
 * browser's own step for a scroll box, arrived at the same way — by what reads
 * as a nudge rather than a jump.
 */
const LINE_STEP_PX = 48;

/**
 * How much of the screen a paged scroll keeps, in pixels. Also the floor on a
 * page, so paging a body barely taller than the overlap still moves.
 */
const PAGE_KEEP_PX = 48;

/**
 * What counts as the way into a pin that named no entry point of its own: the
 * first thing in it a reader could have Tabbed to anyway. Deliberately the
 * ordinary tab-stop set — a pin with something better in mind implements
 * `PinController.focus` and is asked that instead.
 */
const ENTRY_SELECTOR = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), '
  + 'textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * The conversation tab on screen, which owns column selection and is therefore
 * the only thing that can reveal a thread.
 * @returns {any} The active `<conversation-tab>`, or null.
 */
function activeTab() {
  return document.querySelector('conversation-tab.is-active');
}

/**
 * Write generated text into a composer at its caret, on a line of its own.
 *
 * Insertion, never replacement, and through the composer's own
 * {@link insertAtCaret} — so a half-written message survives it, one undo takes
 * the text back out, and the box settles exactly as it would around typing.
 * Nothing is sent: the text sits there to be read back, edited and sent by hand.
 * @param {any} composer - The composer element, or null when there is none.
 * @param {string} text - What to put in it.
 * @returns {boolean} True when the text landed.
 */
function pasteIntoComposer(composer, text) {
  const textarea = /** @type {HTMLTextAreaElement|null} */ (composer?.querySelector?.('textarea'));
  if (!textarea) return false;
  const caret = textarea.selectionStart ?? textarea.value.length;
  const before = textarea.value.slice(0, caret);
  // A caret left mid-sentence gets a break first: the review's header has to
  // start a line to be read as one, rather than spliced into what was there.
  const lead = before !== '' && !before.endsWith('\n') ? '\n' : '';
  insertAtCaret(composer, textarea, lead + text);
  return true;
}

/**
 * The composer bound to one thread, or null when this window has none for it.
 *
 * The thread's own box, found by the binding rather than by what is on screen:
 * `getComposer()` answers with whichever column the user is working in, so a
 * review read on a sub-thread would otherwise be pasted into the root's box. A
 * detached board has no tab bar at all, which is how a board window discovers it
 * has nowhere of its own to put text.
 *
 * It must also be a box that is still in the document: text put in a box the
 * window has taken out of the page is text put nowhere — nobody can see it, and
 * nothing will ever send it.
 * @param {any} thread - The thread whose box is wanted.
 * @returns {any} The composer element, or null.
 */
function composerForThread(thread) {
  const id = thread?.conversation?.id;
  const tab = /** @type {any} */ (id ? conversationTabFor(id) : null);
  if (!tab?.isConnected) return null;
  const wanted = thread.threadItemId ?? null;
  return [...tab.querySelectorAll('composer-box')]
    .find((box) => (/** @type {any} */ (box).threadItemId ?? null) === wanted) || null;
}

/**
 * One thread's composer as a draft sees it ({@link DraftBox}), or null when
 * this window shows no box for it. Putting text in focuses the box and rings
 * it, so the user sees where it went.
 * @param {any} thread - The thread whose box is wanted.
 * @returns {DraftBox|null} The box, or null.
 */
export function draftBoxFor(thread) {
  const composer = composerForThread(thread);
  const textarea = /** @type {HTMLTextAreaElement|null} */ (composer?.querySelector?.('textarea'));
  if (!composer || !textarea) return null;
  return {
    isEmpty: () => (typeof composer.isEmpty === 'function' ? composer.isEmpty() : !textarea.value.trim()),
    put: (text) => {
      pasteIntoComposer(composer, text);
      textarea.focus({ preventScroll: true });
      spotlightElement(composer.querySelector('[data-help-anchor="composer"]') ?? composer);
    },
  };
}

/**
 * Put text the app offers in one thread's composer, by the rule of
 * {@link draftInto}: only an empty box, on a thread with no turn running, and
 * no box on screen is a refusal, never a send. What a link offers relayed from
 * a detached board goes through here.
 * @param {any} thread - The thread the text belongs to.
 * @param {string} text - What to put in its box.
 * @returns {DraftRefusal|null} Why it was not put there, or null when it was.
 */
export function draftForThread(thread, text) {
  return draftInto(thread, text, draftBoxFor(thread));
}

/**
 * Hand generated text to the user on one thread: into that thread's composer,
 * or — when this window has no box for it — sent as an ordinary message rather
 * than dropped.
 *
 * Exported for the same reason {@link revealInConversation} is: it happens in
 * whichever window has the columns. A detached board relays it to the window it
 * was opened from, and that window runs this, so both ends do the identical thing
 * and a pin never has to know which window it is in.
 * @param {any} thread - The thread the text belongs to.
 * @param {string} text - The message.
 * @returns {Promise<'pasted'|'sent'>} Resolves once it is in the box, or away: which of the two.
 */
export async function composeForThread(thread, text) {
  if (pasteIntoComposer(composerForThread(thread), text)) return 'pasted';
  const reason = await thread.conversation.sendMessage(
    text, thread.threadItemId ?? null, thread,
    { consumeComposer: false, interpretCommands: false }
  );
  // Read by the review panel, which shows it; no tool reaches this path.
  if (reason) throw new Error(t("Couldn't send the review: {reason}", { reason }));
  return 'sent';
}

/**
 * Point the conversation at something a pin found: a thread's column, or one
 * item wherever it lives.
 *
 * Exported because a reveal always happens *here*, in the window that has the
 * columns — a detached board sends it to the window it was detached from, and
 * that window runs this. Both ends therefore do the identical thing, which is
 * what lets a pin be written without knowing which window it is in.
 * A `tool` target names a tool call (`id`) and the thread it ran in (`thread`),
 * and lands on that call's row in the conversation on screen.
 * @param {{kind: string, id: string|null, thread?: string|null}} target - What to point at.
 * @returns {void}
 */
export function revealInConversation(target) {
  const tab = activeTab();
  if (!tab) return;
  if (target.kind === 'tool') {
    revealInConversation(resolveToolTarget(tab.getConversation?.(), target));
    return;
  }
  if (target.kind === 'thread') {
    tab.revealThread?.(target.id ?? null);
    return;
  }
  if (target.kind === 'item' && target.id) tab.revealItem?.(target.id);
}

/**
 * Turn a reveal of a tool call into a reveal of its row — or, when the row
 * cannot be found, of the thread it ran in, which is the nearest thing that can.
 * @param {any} conversation - The conversation the call was made in.
 * @param {{kind: string, id: string|null, thread?: string|null}} target - A `tool` reveal.
 * @returns {{kind: string, id: string|null}} An `item` or `thread` reveal.
 */
export function resolveToolTarget(conversation, target) {
  const action = findToolAction(conversation, target.thread ?? null, target.id || '');
  const itemId = action ? itemField(action, 'itemId') : '';
  return typeof itemId === 'string' && itemId ? { kind: 'item', id: itemId } : { kind: 'thread', id: target.thread ?? null };
}

/**
 * Bring this window forward on a conversation, switching to it if it is not the
 * one on screen — what every reveal aimed at another conversation does first.
 *
 * The switch is the point, not a side effect: the user asked to see something in
 * that conversation, so recording it as the one they are on is what they meant.
 * @param {any} session - This viewer's session.
 * @param {string} conversationId - The conversation to show.
 * @returns {Promise<boolean>} False when a switch was called for and did not
 *   happen, or was overtaken before its tab was shown (whenTabShown), so there
 *   is no point going on to point at anything. A conversation this viewer does
 *   not have is not a failure — there was nothing to switch to.
 */
export async function showConversation(session, conversationId) {
  // Raised first, and not at the end. A window nobody is looking at has its
  // timers throttled, so the wait below can take a second there — and a window
  // that comes forward a second after the click looks like a window that
  // ignored it.
  raiseThisWindow();
  if (!conversationId || !session?.getConversation?.(conversationId)) return true;
  if (session.getVisibleConversation?.()?.id === conversationId) return true;
  // Hydrate before switching: a column built from an unloaded conversation has
  // no thread to point at yet, and a reveal after this would land on nothing.
  await session.ensureConversationLoaded?.(conversationId);
  if (!session.switchConversation?.(conversationId)) return false;
  return whenTabShown(session, conversationId);
}

/**
 * A config as a string that two equal configs share whatever order their keys
 * were written in. The server marshals config in an order of its own, so a pin's
 * write and the store's echo of it are the same config spelled differently.
 * @param {unknown} value - A config, or any value inside one.
 * @returns {string} Its canonical JSON.
 */
function canonicalConfig(value) {
  return JSON.stringify(value, (_key, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner)
    ? Object.fromEntries(Object.keys(inner).sort().map((key) => [key, inner[key]]))
    : inner));
}

class PinboardContent extends JugglerElement {
  constructor() {
    super();
    /** @type {import('../model/session.js').default|null} @private */
    this._session = null;
    /** @type {HTMLElement|null} @private */
    this._toolbar = null;
    /** @type {HTMLElement|null} @private */
    this._title = null;
    /** @type {HTMLElement|null} @private */
    this._subtitle = null;
    /** @type {HTMLElement|null} @private */
    this._actions = null;
    /** @type {HTMLElement|null} @private */
    this._body = null;
    /** @type {Pin|null} @private The pin currently mounted. */
    this._pin = null;
    /**
     * What was on show when the element left the document — a pin, or null for
     * the empty state — so connectedCallback can show it again. Null when it was
     * never shown anything.
     * @type {{pin: Pin|null}|null} @private
     */
    this._leftShowing = null;
    /** @type {PinActiveContext|null} @private */
    this._active = null;
    /** @type {import('juggler/pinboard-item-type').PinController|null} @private */
    this._controller = null;
    /** @type {AbortController|null} @private */
    this._abort = null;
    /**
     * The pins that stay mounted while another tab is showing, by pin id — the
     * ones whose type asked for `retain`. Each holds the element it was mounted
     * into, its controller, its own AbortController — retention means the pin's
     * signal outlives the tab switch that hid it — and the pin exactly as it was
     * handed over, normalized config and all, so that what a hidden pin is told
     * later is what it was mounted with rather than a second reading of the
     * board that might have moved on.
     *
     * The element is hidden in place and never moved: reparenting an `<iframe>`
     * reloads it, which would undo the whole point of keeping it.
     * @type {Map<string, {element: HTMLElement, controller: import('juggler/pinboard-item-type').PinController|null, abort: AbortController, pin: Pin}>} @private
     */
    this._retained = new Map();
    /**
     * The element the pin on screen was mounted into, when that pin is not a
     * retained one. Removed on the way out; a retained pin's element is in
     * {@link _retained} instead and is only hidden.
     * @type {HTMLElement|null} @private
     */
    this._transientSlot = null;
    /** @type {HTMLElement|null} @private Where the empty/missing/error states are drawn. */
    this._placeholder = null;
    /**
     * Where each pin was scrolled to, by pin id. Viewer-local reading position,
     * kept for the life of this element.
     * @type {Map<string, number>} @private
     */
    this._scrollTops = new Map();
    /**
     * What each pin handed back from `saveViewState()` the last time it was torn
     * down, by pin id, to give back as `viewState` when it is next mounted. Like
     * {@link _scrollTops}, viewer-local and kept for the life of this element;
     * forgotten when the pin leaves the board.
     * @type {Map<string, unknown>} @private
     */
    this._viewStates = new Map();
    /**
     * Whether the pin on screen holds unsaved work, as it last said
     * ({@link showsUnsaved}); null until it is first asked.
     * @type {{id: string, unsaved: boolean}|null} @private
     */
    this._unsavedOnScreen = null;
    /**
     * The configs the mounted pin has written `inPlace` and whose echo from the
     * store has not come back yet, oldest first, each in {@link canonicalConfig}
     * form. An echo of one of these is the pin's own state coming home, and must
     * not rebuild the pin that is already showing it.
     * @type {Map<string, string[]>} @private
     */
    this._inPlaceWrites = new Map();
    /**
     * Told after the board's snapshot names another conversation or thread —
     * what the services re-point a review draft and reorder the task list on.
     * @type {Set<() => void>} @private
     */
    this._viewMoveListeners = new Set();
    /**
     * Listeners with news waiting — one entry each, however many times they
     * were told. See {@link _scheduleNotify}.
     * @type {Map<(...args: any[]) => void, {what: string, signal: AbortSignal|undefined}>} @private
     */
    this._pendingNotify = new Map();
    /** @type {number|null} @private The frame the pending notifications will go out on. */
    this._notifyFrame = null;
    /** @type {ReturnType<typeof setTimeout>|null} @private The frame's understudy. */
    this._notifyTimer = null;
    /**
     * The actions the toolbar's buttons stand for, read at click time rather
     * than captured when they were drawn. The buttons outlive any one list —
     * that is the point of {@link _renderActions}'s guard — and a button holding
     * the list it was built from would run an action assembled against a
     * transcript that has since moved on.
     * @type {PinAction[]} @private
     */
    this._actionList = [];
    /** @type {string} @private What the drawn toolbar says, to spot a real change. */
    this._actionSignature = '';
    /** @type {(() => void)|null} @private Closes the open `⋯` menu, while there is one. */
    this._closeOverflow = null;
    /**
     * Whether anyone can read what is drawn here. The surface above says so:
     * the docked panel is put away with a transform and stays in the document,
     * so nothing about this element or its layout gives the answer. True until
     * told otherwise, because an element nobody has claimed is an element on
     * screen.
     * @type {boolean} @private
     */
    this._visible = true;
    /**
     * Each mount's sight, by the controller of that mount: one per mount, kept
     * across the contexts `update` is handed, and ended with its signal.
     * @type {Map<AbortController, import('../services/pin-visibility.js').PinSight>} @private
     */
    this._sights = new Map();
    /** @private */
    this._onWindowVisibility = () => {
      for (const sight of this._sights.values()) sight.set('window', document.hidden);
    };
    /**
     * Takes this board out of what a close asks about; set while it is in the
     * document, where its pins can hold work.
     * @type {(() => void)|null}
     * @private
     */
    this._stopUnsavedWork = null;
  }

  connectedCallback() {
    document.addEventListener('visibilitychange', this._onWindowVisibility);
    this._stopUnsavedWork?.();
    this._stopUnsavedWork = registerUnsavedWork(() => this.unsavedWork());
    this._build();
    // Leaving the document ended the pin, and the panel above will not hand the
    // same one over again: show it afresh rather than stand empty.
    const left = this._leftShowing;
    this._leftShowing = null;
    if (left && this._active) this.setPin(left.pin, this._active);
  }

  /**
   * Say whether the board is on screen. A closed board holds its pin's news
   * instead of drawing it, and is handed all of it at once when it comes back.
   * @param {boolean} visible - Whether anyone can read this.
   * @returns {void}
   */
  setVisible(visible) {
    if (this._visible === visible) return;
    this._visible = visible;
    for (const sight of this._sights.values()) sight.set('board', !visible);
    if (visible && this._pendingNotify.size) this._scheduleFlush();
  }

  /**
   * Supply the session the context-items service reads through. The panel above
   * owns it; this element only ever reads.
   * @param {import('../model/session.js').default|null} session - The viewer's session.
   * @returns {void}
   */
  setSession(session) {
    this._session = session;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('visibilitychange', this._onWindowVisibility);
    this._stopUnsavedWork?.();
    this._stopUnsavedWork = null;
    this._closeOverflow?.();
    if (this._active) this._leftShowing = { pin: this._pin };
    this._unmount();
    // Retention is for a pin that is off screen, not for one whose board has
    // left the document: nothing may still be running against a board nobody
    // can reach.
    this._dropAllSlots();
    this._cancelNotify();
  }

  /**
   * Show a pin, or the empty state when there is nothing pinned. Re-showing the
   * pin already mounted leaves it alone — a board change elsewhere must not
   * rebuild the pin being read.
   * @param {Pin|null} pin - The active pin, or null for the empty state.
   * @param {PinActiveContext} active - The current active-context snapshot.
   * @returns {boolean} True if the body was rebuilt, false if the pin already
   *   mounted was left alone.
   */
  setPin(pin, active) {
    this._active = active;
    const ownEcho = !!(pin && this._pin && pin.id === this._pin.id && this._takeOwnEcho(pin));
    if (ownEcho || (pin && this._pin && pin.id === this._pin.id
      && JSON.stringify(pin.config) === JSON.stringify(this._pin.config))) {
      // An echo may be of an earlier write than the pin's latest, so the config
      // the pin is showing stays the one it last wrote.
      this._pin = ownEcho && this._pin ? { ...pin, config: this._pin.config } : pin;
      this._renderToolbar();
      this._renderActions();
      return false;
    }
    // A find belongs to the pin it was run against, and that pin is about to be
    // put away. Its matches would otherwise stay counted against a body that no
    // longer holds them.
    findBar.closeFor(this);
    this._unmount();
    this._pin = pin;
    this._renderToolbar();
    if (!pin) {
      this._renderEmpty();
      this._renderActions();
      return true;
    }
    this._mount(pin);
    this._renderActions();
    return true;
  }

  /**
   * Hand the mounted pin a new active-context snapshot. An item type that offers
   * `update()` re-renders in place; one that doesn't is a view of its config
   * alone and has nothing to re-read.
   * @param {PinActiveContext} active - The new snapshot.
   * @returns {void}
   */
  setActiveContext(active) {
    const previousConversation = this._active?.conversation?.id || '';
    const previousThread = this._active?.thread?.id ?? null;
    this._active = active;
    // An empty board's cards say what can be added, and that is the context's
    // to decide: a project arriving makes a card live.
    if (!this._pin) this._renderEmpty();
    // A review draft belongs to the thread it will be sent to, and the task list
    // puts the conversation being read first, so a move between threads or
    // conversations is news to the services. Told before anything below can
    // re-read.
    if ((active?.conversation?.id || '') !== previousConversation
      || (active?.thread?.id ?? null) !== previousThread) {
      for (const listener of [...this._viewMoveListeners]) {
        try {
          listener();
        } catch (err) {
          console.error('[Pinboard] A view-move listener failed:', err);
        }
      }
    }
    this._renderToolbar();
    // Every mounted pin hears this, not only the one on screen: a retained pin
    // is still running against the active context, and one that learned of a
    // conversation change only when the user happened to switch back to it
    // would have been reading the wrong conversation until they did.
    for (const [pinId, kept] of [...this._retained]) {
      if (this._pin && pinId === this._pin.id) continue;
      this._updateRetained(kept);
    }
    const update = this._controller?.update;
    if (!update || !this._pin || !this._abort) return;
    try {
      update(this._pinContext(this._pin, this._abort));
    } catch (err) {
      this._renderError(err);
      return;
    }
    this._renderActions();
  }

  /**
   * Hand one hidden retained pin a new active-context snapshot. Its failure is
   * its own: a pin nobody is looking at must not replace the body of the pin
   * they are, so this logs and drops the pin rather than drawing an error over
   * something unrelated.
   * @param {{controller: import('juggler/pinboard-item-type').PinController|null, abort: AbortController, pin: Pin}} kept - Its mount.
   * @private
   */
  _updateRetained(kept) {
    const update = kept.controller?.update;
    if (typeof update !== 'function') return;
    try {
      update(this._pinContext(kept.pin, kept.abort));
    } catch (err) {
      console.error(`[Pinboard] Retained item type "${kept.pin.type}" failed to update:`, err);
      this._dropSlot(kept.pin.id);
    }
  }

  /**
   * Where ⌘F searches on the board: the body, which is the one thing here that
   * scrolls, with the bar floating in this element so it sits under the pin's
   * toolbar rather than over it, and out of the body's own scroll.
   *
   * Only a pin actually on screen can be searched — a slot exists per pin, and a
   * retained one that isn't the active tab is hidden, so the visible slot is the
   * test. No slot means the empty state or a placeholder, and ⌘F falls through to
   * the browser's own find. A pin that draws itself into an `<iframe>` can't be
   * searched either: matching walks this document's text nodes and stops at the
   * frame boundary.
   * @returns {import('./find-bar.js').FindTarget|null} The find descriptor, or null when no pin is on screen.
   */
  getFindTarget() {
    const root = /** @type {HTMLElement|null} */ (this.querySelector('.pinboard-content__body'));
    if (!root || !root.querySelector('.pinboard-content__slot:not([hidden])')) return null;
    return {
      root,
      mount: this,
      label: t('Find in pinboard'),
      restoreFocus: () => this.focusBody(),
    };
  }

  /**
   * Move focus into the body: the item type's own entry point if it named one,
   * else the panel region itself.
   * @returns {void}
   */
  focusBody() {
    try {
      if (this._controller?.focus) {
        this._controller.focus();
        return;
      }
    } catch (err) {
      console.error('[Pinboard] Item type failed to take focus:', err);
    }
    this.focusRegion();
  }

  /**
   * Put focus on the region itself, deliberately short of the pin.
   *
   * This is where the arrow keys leave focus as they step along the tabs, and
   * why they are not {@link focusBody}: a pin that names an entry point means it
   * for a reader who has arrived, and a pin whose entry point is a text field
   * would swallow the next press of the very key that brought them here.
   * @returns {void}
   */
  focusRegion() {
    // Focus arrives in the same tick the panel is still translated off the
    // right edge, and a plain focus() scrolls every ancestor that can scroll to
    // reveal it. `.app-main` is `overflow: clip` so that it cannot (app-shell.css);
    // `preventScroll` keeps this call from relying on that.
    this.focus({ preventScroll: true });
  }

  /**
   * Move focus into the pin, for a reader who asked to be in it: the type's own
   * entry point if it named one, else the first control it drew.
   * @returns {boolean} True when focus went somewhere inside the pin.
   */
  enterPin() {
    try {
      if (this._controller?.focus) {
        this._controller.focus();
        return true;
      }
    } catch (err) {
      console.error('[Pinboard] Item type failed to take focus:', err);
    }
    const first = /** @type {HTMLElement|null} */ (this._body?.querySelector(ENTRY_SELECTOR) ?? null);
    if (!first) return false;
    first.focus({ preventScroll: true });
    return true;
  }

  /**
   * Whether a node is part of the pin rather than the region around it. What the
   * board may act on without taking something out of a reader's hands is decided
   * by this: inside the pin, the pin's keys are its own.
   * @param {EventTarget|null} node - Usually a keystroke's target.
   * @returns {boolean} True when the node sits inside the mounted pin.
   */
  isInsidePin(node) {
    return !!this._body && node instanceof Node && this._body.contains(node) && node !== this._body;
  }

  /**
   * Scroll the pin from the keyboard.
   *
   * Done by hand because focus is on the region and the scroll box is inside it:
   * the browser scrolls the nearest scrollable ANCESTOR of what is focused, which
   * from here is the page, not the pin.
   * @param {'line'|'page'|'edge'} step - How far.
   * @param {number} direction - -1 for up, 1 for down.
   * @returns {boolean} True when there was a pin to scroll.
   */
  scrollPin(step, direction) {
    const body = this._body;
    if (!body) return false;
    if (step === 'edge') {
      body.scrollTo({ top: direction < 0 ? 0 : body.scrollHeight });
      return true;
    }
    // A page keeps a couple of lines of what was on screen, so a paged read has
    // an overlap to pick the thread up from rather than a seam.
    const amount = step === 'page'
      ? Math.max(body.clientHeight - PAGE_KEEP_PX, PAGE_KEEP_PX)
      : LINE_STEP_PX;
    body.scrollBy({ top: amount * direction });
    return true;
  }

  /**
   * Build the fixed chrome once.
   * @private
   */
  _build() {
    if (this._body) return;
    this.id = PINBOARD_BODY_ID;
    // Focusable, but not a tab stop. It is the tab strip's panel, so focusBody()
    // has to be able to put focus here when an item type offers nowhere better;
    // reaching it by Tab only drew a ring around the whole band on the way to
    // the controls inside it, which are the things worth stopping on.
    this.tabIndex = -1;

    const toolbar = document.createElement('div');
    toolbar.className = 'pinboard-item-toolbar';
    const text = document.createElement('div');
    text.className = 'pinboard-item-toolbar__text';
    const title = document.createElement('div');
    title.className = 'pinboard-item-toolbar__title text-truncate';
    const subtitle = document.createElement('div');
    subtitle.className = 'pinboard-item-toolbar__subtitle text-truncate';
    text.append(title, subtitle);
    const actions = document.createElement('div');
    actions.className = 'pinboard-item-toolbar__actions';
    actions.hidden = true;
    toolbar.append(text, actions);

    const body = document.createElement('div');
    body.className = 'pinboard-content__body';
    body.addEventListener('scroll', () => {
      if (this._pin) this._scrollTops.set(this._pin.id, body.scrollTop);
    });

    // The states the host draws in a pin's place get an element of their own
    // rather than the run of the body, because the body may be holding retained
    // pins that are merely hidden, and emptying it would end them.
    const placeholder = document.createElement('div');
    placeholder.className = 'pinboard-content__placeholder';
    placeholder.hidden = true;
    body.appendChild(placeholder);

    this.append(toolbar, body);
    this._toolbar = toolbar;
    this._title = title;
    this._subtitle = subtitle;
    this._actions = actions;
    this._body = body;
    this._placeholder = placeholder;
  }

  /**
   * Say what the active pin is. The board toolbar above establishes the surface,
   * so this names the thing, not the board.
   *
   * A pin that names a path is titled by the path alone, in monospace: the name
   * above the path it came from said the same thing twice, and the half worth
   * reading was the one underneath. The path is stamped on the element for the
   * app-wide right-click menu, which is why nothing here builds one.
   * @private
   */
  _renderToolbar() {
    if (!this._toolbar || !this._title || !this._subtitle) return;
    const pin = this._pin;
    if (!pin) {
      this._toolbar.hidden = true;
      // Emptied as well as hidden. What is left here is the name of a pin that is
      // no longer on the board, and the path stamp arms the app-wide right-click
      // menu — neither should outlive the tab it described.
      this._title.classList.remove('pinboard-item-toolbar__title--path');
      delete this._title.dataset.filePath;
      this._title.textContent = '';
      this._subtitle.textContent = '';
      this._subtitle.hidden = true;
      this.removeAttribute('role');
      this.removeAttribute('aria-labelledby');
      return;
    }
    // A type that draws a head line of its own asks for no toolbar above it.
    this._toolbar.hidden = pinboardItemRegistry.getType(pin.type)?.drawsToolbar === false;
    this.setAttribute('role', 'tabpanel');
    this.setAttribute('aria-labelledby', `pinboard-tab-${pin.id}`);
    const description = describePin(pin, this._active);
    const live = this._liveDescription();
    const path = description.path || '';
    this._title.classList.toggle('pinboard-item-toolbar__title--path', !!path);
    if (path) {
      this._title.dataset.filePath = path;
      this._writePathTitle(formatDisplayPath(path));
    } else {
      delete this._title.dataset.filePath;
      this._title.textContent = live.title || description.title;
    }
    // What is running behind the pin says more than where it is.
    const subtitle = runningLine(taskInventory.heldBy(pin.id))
      || (path ? '' : (live.subtitle || description.subtitle || ''));
    this._subtitle.textContent = subtitle;
    this._subtitle.hidden = !subtitle;
  }

  /**
   * What the mounted pin says of itself as it runs, over what its config says:
   * its controller's `describe()`. Best-effort, like every call into a type.
   * @returns {{title?: string, subtitle?: string}} Its words; empty for none.
   * @private
   */
  _liveDescription() {
    const describe = this._controller?.describe;
    if (typeof describe !== 'function' || !this._pin) return {};
    try {
      const said = describe();
      if (!said || typeof said !== 'object') return {};
      return {
        title: typeof said.title === 'string' ? said.title : '',
        subtitle: typeof said.subtitle === 'string' ? said.subtitle : '',
      };
    } catch (err) {
      console.error(`[Pinboard] Item type "${this._pin.type}" failed to describe itself:`, err);
      return {};
    }
  }

  /**
   * Write a path as its directories and its name, so the two can be treated
   * differently: only the directories ellipse when the board is narrow, and the
   * name keeps the foreground colour. `textContent` still reads as the whole
   * path, which is what a copy or a test asks for.
   * @param {string} path - The path to show, as the user should read it.
   * @private
   */
  _writePathTitle(path) {
    if (!this._title) return;
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
    const dir = document.createElement('span');
    dir.className = 'pinboard-item-toolbar__dir text-truncate';
    dir.textContent = path.slice(0, cut);
    const name = document.createElement('span');
    name.className = 'pinboard-item-toolbar__name';
    name.textContent = path.slice(cut);
    this._title.replaceChildren(dir, name);
  }

  /**
   * Draw the toolbar's controls from whatever the mounted item type offers. A
   * pin that names a path gets the app's file controls first, so open, copy and
   * reveal are the same three buttons in the same order here as anywhere else a
   * path is shown. Then each action: one with a `primary` flag or an icon gets a
   * button of its own; the rest wait behind the `⋯`, which is not drawn at all
   * when there is nothing to put in it. A button whose action has choices is a
   * split button when the action has a run of its own, and otherwise a menu
   * button that only opens them.
   * @private
   */
  _renderActions() {
    const host = this._actions;
    if (!host) return;

    const actions = [...this._hostActions(), ...this._pinActions()];
    const path = this._pin ? (describePin(this._pin, this._active).path || '') : '';
    // What the toolbar can be asked to do changes far less often than what the
    // pin is showing — most of the time, never. Throwing away every button and
    // building it again on each notification would rebuild the whole toolbar
    // for every pin on every transaction of every conversation.
    // The list itself is always kept, because the buttons dispatch through it.
    const signature = [path, ...actions.map((action) => [
      action.label, action.title || '', action.disabled === true, !!action.primary, action.icon || '',
      action.shortcut || '', typeof action.run === 'function',
      ...(action.menu || []).map((item) => `${item.label}\u0002${item.disabled === true}\u0002${item.checked ?? ''}\u0002${item.group || ''}`),
    ].join('\u0000'))].join('\u0001');
    this._actionList = actions;
    if (signature === this._actionSignature) return;
    this._actionSignature = signature;

    // A press that changes what its own button says (a size it names) redraws
    // the toolbar under the keyboard; the control the user was on keeps focus.
    const focused = /** @type {HTMLElement|null} */ (document.activeElement);
    const refocus = focused && host.contains(focused) ? focused.dataset.actionKey || '' : '';

    // The `⋯` it may hang from is about to be replaced.
    this._closeOverflow?.();
    host.replaceChildren();
    const fileActions = createFileActions(path, { toolbar: true });
    if (fileActions) host.appendChild(fileActions);
    if (!actions.length) {
      host.hidden = !fileActions;
      return;
    }
    host.hidden = false;

    /** @type {number[]} */
    const overflow = [];
    actions.forEach((action, index) => {
      const menuOnly = typeof action.run !== 'function';
      const icon = menuOnly ? '' : ACTION_ICONS[action.icon || ''] || '';
      if (!icon && !action.primary) {
        overflow.push(index);
        return;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn-ghost pinboard-item-toolbar__action';
      button.dataset.actionKey = `${action.id || action.label}`;
      button.disabled = action.disabled === true;
      if (menuOnly) {
        // Nothing to do but offer its choices: the label and a chevron, one
        // button that opens them.
        button.classList.add('pinboard-item-toolbar__action--menu');
        const label = document.createElement('span');
        label.textContent = action.label;
        const chevron = document.createElement('span');
        chevron.className = 'icon-chevron-down';
        chevron.setAttribute('aria-hidden', 'true');
        button.append(label, chevron);
        if (action.title) button.title = action.title;
        button.setAttribute('aria-haspopup', 'menu');
        button.setAttribute('aria-expanded', 'false');
        button.addEventListener('click', () => this._toggleChoices(button, index));
        host.appendChild(button);
        return;
      }
      if (icon) {
        // The label is what the control is called, whether it is drawn as words
        // or as a picture — so it stays, as the tooltip and to a screen reader.
        // It is the pin's own, already in the active locale.
        button.classList.add('pinboard-item-toolbar__action--icon');
        button.innerHTML = icon;
        button.title = action.title || action.label;
        button.setAttribute('aria-label', action.title || action.label);
      } else {
        button.textContent = action.label;
        if (action.title) {
          button.title = action.title;
          button.setAttribute('aria-label', action.title);
        }
      }
      if (action.shortcut) button.title = `${action.title || action.label} (${action.shortcut})`;
      button.addEventListener('click', () => this._runActionAt(index, button));
      if (!action.menu?.length) {
        host.appendChild(button);
        return;
      }
      // An action with further choices is a split button: the button does the
      // usual thing, the caret beside it offers the others.
      const split = document.createElement('div');
      split.className = 'pinboard-item-toolbar__split';
      const caret = document.createElement('button');
      caret.type = 'button';
      caret.className = 'btn-ghost pinboard-item-toolbar__caret';
      caret.innerHTML = '<span class="icon-chevron-down" aria-hidden="true"></span>';
      caret.setAttribute('aria-label', t('More choices for {action}', { action: action.label }));
      caret.setAttribute('aria-haspopup', 'menu');
      caret.setAttribute('aria-expanded', 'false');
      caret.dataset.actionKey = `${button.dataset.actionKey}\u0000caret`;
      caret.disabled = button.disabled;
      caret.addEventListener('click', () => this._toggleChoices(caret, index));
      split.append(button, caret);
      host.appendChild(split);
    });
    if (overflow.length) host.appendChild(this._overflowButton(overflow));
    if (refocus) {
      /** @type {HTMLElement|undefined} */ ([...host.querySelectorAll('[data-action-key]')]
        .find((el) => /** @type {HTMLElement} */ (el).dataset.actionKey === refocus))?.focus();
    }
  }

  /**
   * Open or close the menu of one action's further choices, from its caret or
   * its menu button.
   * @param {HTMLElement} control - The control pressed.
   * @param {number} index - The action's place in the list last returned.
   * @private
   */
  _toggleChoices(control, index) {
    if (this._closeOverflow) {
      this._closeOverflow();
      return;
    }
    this._openMenu(control, (this._actionList[index]?.menu || []).map((_item, sub) => ({ index, sub })));
  }

  /**
   * The `⋯` that holds the actions without a button of their own.
   * @param {number[]} overflow - Their places in the list last returned.
   * @returns {HTMLButtonElement} The button.
   * @private
   */
  _overflowButton(overflow) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'btn-ghost pinboard-item-toolbar__more';
    more.dataset.actionKey = '\u0000more';
    // A glyph rather than the `⋯` character, which sits wherever the font's
    // math axis puts it rather than in the middle of the button.
    more.innerHTML = '<span class="icon-more-horiz" aria-hidden="true"></span>';
    more.setAttribute('aria-label', t('More actions'));
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('click', () => {
      if (this._closeOverflow) this._closeOverflow();
      // An action's further choices follow it in the menu, set in under it.
      else this._openMenu(more, overflow.flatMap((index) => [
        { index, sub: -1 },
        ...(this._actionList[index]?.menu || []).map((_item, sub) => ({ index, sub })),
      ]));
    });
    return more;
  }

  /**
   * The actions the board itself adds for a pin: a Stop for the held tasks
   * that belong to it, so whatever a pin has running can be stopped where it
   * is shown, whatever its type.
   * @returns {PinAction[]} The board's actions, before the pin's own.
   * @private
   */
  _hostActions() {
    if (!this._pin) return [];
    const held = taskInventory.heldBy(this._pin.id);
    if (!held.length) return [];
    const only = held.length === 1 ? held[0] : null;
    return [{
      id: 'board:stop',
      label: t('Stop'),
      title: only
        ? t('Stop {command}', { command: taskName(only) })
        : t('{n, plural, one {Stop the task running in it} other {Stop the # tasks running in it}}', { n: held.length }),
      primary: true,
      run: async () => {
        await Promise.all(held.map((p) => shellStopProcess({ id: p.id })));
      },
    }];
  }

  /**
   * Open a menu of actions under the control that asked: the `⋯`, or a split
   * button's caret. One row per entry, read from the action list as it stands
   * now; an entry with a `sub` of 0 or more is that action's further choice.
   * @param {HTMLElement} more - The control it hangs from.
   * @param {{index: number, sub: number}[]} entries - What to list.
   * @private
   */
  _openMenu(more, entries) {
    const surface = document.createElement('nav');
    surface.className = 'dropdown-menu pinboard-item-toolbar-menu is-open';
    const list = document.createElement('menu');
    const nested = entries.some((entry) => entry.sub < 0);
    /** @param {string} text */
    const heading = (text) => {
      const caption = document.createElement('li');
      caption.className = 'menu-header menu-header-plain caps-label';
      caption.textContent = text;
      list.appendChild(caption);
    };
    for (const { index, sub } of entries) {
      const parent = this._actionList[index];
      const action = sub >= 0 ? parent?.menu?.[sub] : parent;
      if (sub < 0 && typeof action?.run !== 'function') {
        // An action that is only its choices heads them: a label, not a row.
        heading(action?.label || '');
        continue;
      }
      // Choices of a group of their own follow a caption naming it.
      const group = sub >= 0 ? action?.group || '' : '';
      if (group && group !== (sub > 0 ? parent?.menu?.[sub - 1]?.group || '' : '')) heading(group);
      const row = document.createElement('li');
      row.className = 'menu-item';
      if (sub >= 0 && nested) row.classList.add('pinboard-item-toolbar-menu__choice');
      if (sub >= 0 && typeof action?.checked === 'boolean') {
        // One of a set, the chosen one ticked — `aria-checked` greens the row
        // and its tick (patterns/menus.css); unticked rows keep the gutter.
        row.setAttribute('role', 'menuitemradio');
        row.setAttribute('aria-checked', String(action.checked));
        const tick = document.createElement('span');
        tick.className = 'pinboard-item-toolbar-menu__check';
        tick.setAttribute('aria-hidden', 'true');
        if (action.checked) tick.innerHTML = CHECK_SVG;
        row.appendChild(tick);
      }
      const name = document.createElement('span');
      name.className = 'menu-item-name';
      name.textContent = action?.label || '';
      row.appendChild(name);
      if (action?.shortcut) {
        const keys = document.createElement('span');
        keys.className = 'menu-item-shortcut';
        keys.textContent = action.shortcut;
        row.appendChild(keys);
      }
      if (action?.disabled === true || typeof action?.run !== 'function') {
        row.classList.add('menu-item-unavailable');
      } else {
        row.addEventListener('click', () => {
          this._closeOverflow?.();
          if (sub >= 0) this._runAction(/** @type {PinAction} */ (action));
          else this._runActionAt(index);
        });
      }
      list.appendChild(row);
    }
    applyMenuRoles(list, t('More actions'));
    surface.appendChild(list);

    /** @type {(() => void)|null} */
    let release = null;
    const close = () => {
      this._closeOverflow = null;
      more.setAttribute('aria-expanded', 'false');
      const r = release;
      release = null;
      r?.();
    };
    this._closeOverflow = close;
    release = presentPopup({
      surface,
      anchor: more,
      id: 'pinboard-item-toolbar-menu',
      onClose: close,
      gap: 4,
      insideSelectors: ['.pinboard-item-toolbar-menu', '.pinboard-item-toolbar__more'],
    });
    attachMenuKeyboard(list, { close });
    more.setAttribute('aria-expanded', 'true');
  }

  /**
   * Run the action a drawn button stands for, as the pin most recently listed
   * it. A button is kept while its label, its state and its place are unchanged,
   * so what it stands for has to be looked up when it is pressed rather than
   * held from when it was drawn — the words are the same, but the closure behind
   * them was assembled against whatever the pin had read at the time.
   * An icon button turns while its action is in flight and ignores a second
   * press until it settles: a picture that stays exactly as it was is otherwise
   * the whole of the feedback for a refresh that found nothing changed.
   * @param {number} index - The action's place in the list last returned.
   * @param {HTMLButtonElement} [button] - The control pressed, when there is one.
   * @private
   */
  _runActionAt(index, button) {
    const action = this._actionList[index];
    if (typeof action?.run !== 'function') return;
    const spins = !!button?.classList.contains('pinboard-item-toolbar__action--icon');
    if (spins && button?.classList.contains('is-spinning')) return;
    const settled = this._runAction(action);
    if (!spins || !button || !settled) return;
    button.classList.add('is-spinning');
    void settled.then(() => button.classList.remove('is-spinning'));
  }

  /**
   * Hand the mounted pin one piece of news, then re-ask what it can now do.
   *
   * An action is a function of what the pin found, so anything that changes the
   * body can change the toolbar with it — and the pin has no way to say so. A
   * board window shows why: it mounts its pins against a conversation this
   * viewer has never opened, finds no plan, and learns of one only when the load
   * lands here. Asked once at mount and never again, the list would fill in
   * behind a `Reveal in conversation` still dimmed from the moment there was
   * nothing to reveal.
   * @param {(...args: any[]) => void} listener - The item type's callback.
   * @param {any[]} args - What to hand it.
   * @param {string} what - What changed, for the log when it throws.
   * @private
   */
  _notifyPin(listener, args, what) {
    try {
      listener(...args);
    } catch (err) {
      console.error(`[Pinboard] Item type failed to handle ${what}:`, err);
    }
    this._renderActions();
  }

  /**
   * Hold one piece of news for a listener until the next frame, and tell it once
   * however many times it arrives.
   *
   * The signals a pin watches are not paced by anything a pin would recognise.
   * `conversation:changed` is emitted per applied Yjs transaction, so a
   * streaming turn delivers around a hundred a second — and every one of them
   * had the pin walk the whole transcript and rebuild its body, for frames that
   * were never painted. Coalescing is the same answer the conversation bar
   * reached for the same firehose, and the pin does not have to know: it is told
   * that something changed and re-reads, which is what it always did.
   *
   * A closed board holds its news instead of scheduling it. The pin still learns
   * of it — once, on the way back — rather than a hundred times over while
   * nobody is looking.
   *
   * Only the streaming firehose comes through here. A file change, a git
   * status, a task ending and a move between threads are all discrete and
   * already paced by something, and callers read what a pin shows immediately
   * after them — so those are delivered as they arrive.
   * @param {(...args: any[]) => void} listener - The item type's callback.
   * @param {string} what - What changed, for the log when it throws.
   * @param {AbortSignal} signal - The signal of the pin the listener belongs to,
   *   so news held for a pin that has since gone away is dropped rather than
   *   delivered to a controller that has been torn down. Several pins can be
   *   mounted at once — the one on screen and any retained behind it — so "the
   *   pin on screen" is not the same question as "the pin this listener is for".
   * @private
   */
  _scheduleNotify(listener, what, signal) {
    this._pendingNotify.set(listener, { what, signal });
    if (this._visible) this._scheduleFlush();
  }

  /**
   * Book the flush, if one isn't booked. See {@link NOTIFY_FALLBACK_MS} for why
   * two of them are booked and the first to arrive wins.
   * @private
   */
  _scheduleFlush() {
    if (this._notifyFrame !== null || this._notifyTimer !== null) return;
    this._notifyFrame = requestAnimationFrame(() => this._flushNotify());
    this._notifyTimer = setTimeout(() => this._flushNotify(), NOTIFY_FALLBACK_MS);
  }

  /**
   * Deliver everything held. Taken as a batch first, so a listener that watches
   * more than one thing cannot be handed the same news twice by a re-entrant
   * schedule.
   * @private
   */
  _flushNotify() {
    this._clearFlush();
    if (!this._pendingNotify.size) return;
    const pending = this._pendingNotify;
    this._pendingNotify = new Map();
    for (const [listener, held] of pending) {
      if (held.signal?.aborted) continue;
      this._notifyPin(listener, [], held.what);
    }
  }

  /**
   * Drop everything held without delivering it. For a pin on its way out: its
   * listeners belong to a controller that has been torn down.
   * @private
   */
  _cancelNotify() {
    this._pendingNotify.clear();
    this._clearFlush();
  }

  /**
   * Drop the news held for one pin's listeners, leaving everyone else's alone.
   * A board can have several pins mounted at once — the one on screen and any
   * retained ones behind it — so a pin going away must not silence them too.
   * @param {AbortSignal|undefined} signal - The going pin's signal, if it had one.
   * @private
   */
  _dropNotifyFor(signal) {
    if (!signal) return;
    for (const [listener, held] of this._pendingNotify) {
      if (held.signal === signal) this._pendingNotify.delete(listener);
    }
    if (!this._pendingNotify.size) this._clearFlush();
  }

  /**
   * Drop the news held for one listener, because that subscription has ended.
   *
   * News is held for a frame before it is delivered, so a listener can be told
   * to stop while something is still waiting for it. Delivering that afterwards
   * calls back into a pin that has finished with the subscription — the one
   * thing an unsubscribe is asked to prevent — and a pin need not be going away
   * to unsubscribe: one that swaps what it watches keeps its mount, and its
   * signal, throughout.
   *
   * News is held per listener, so a listener subscribed to two services shares
   * one entry and is told once however many of them changed. Ending either
   * subscription drops that entry; the one still running is told again by the
   * next change, which the pin re-reads for in full.
   * @param {(...args: any[]) => void} listener - The listener that has stopped.
   * @private
   */
  _dropPendingNotify(listener) {
    if (!this._pendingNotify.delete(listener)) return;
    if (!this._pendingNotify.size) this._clearFlush();
  }

  /**
   * Stand both booked flushes down — the one that ran, and the one that lost.
   * @private
   */
  _clearFlush() {
    if (this._notifyFrame !== null) cancelAnimationFrame(this._notifyFrame);
    this._notifyFrame = null;
    if (this._notifyTimer !== null) clearTimeout(this._notifyTimer);
    this._notifyTimer = null;
  }

  /**
   * The mounted item type's actions, asked for fresh each time and believed only
   * as far as they are usable. An item type with nothing to offer is the norm.
   * @returns {PinAction[]} The actions to draw.
   * @private
   */
  _pinActions() {
    const getActions = this._controller?.getActions;
    if (!getActions || !this._pin) return [];
    try {
      const actions = getActions();
      if (!Array.isArray(actions)) return [];
      // An action without a run is kept only for its choices, which are then
      // all it offers.
      return actions.filter((action) => action
        && typeof action.label === 'string' && action.label
        && (typeof action.run === 'function' || (Array.isArray(action.menu) && action.menu.length > 0)));
    } catch (err) {
      console.error(`[Pinboard] Item type "${this._pin.type}" failed to list its actions:`, err);
      return [];
    }
  }

  /**
   * Run one toolbar action. What it does is the item type's business; that it
   * failed is the board's, and the status line says so with the error intact.
   * @param {PinAction} action - The action the user chose.
   * @returns {Promise<void>|null} When the action is asynchronous, a promise that
   *   fulfils once it has finished either way — the failure has been reported by
   *   then, so a caller waiting on it only has to know that the waiting is over.
   *   Null when the action was done and dusted before it returned.
   * @private
   */
  _runAction(action) {
    const run = action.run;
    if (typeof run !== 'function') return null;
    // The label is the pin's own, already in the active locale, and is quoted
    // as it stands: recasing it to fit a sentence is English-only grammar.
    const lead = t('“{action}” didn\'t work.', { action: action.label });
    /** @param {any} err - What the action threw or rejected with. */
    const failed = (err) => {
      console.error('[Pinboard] Item action failed:', err);
      pinboardView.setStatus(`${lead} ${extractErrorMessage(err)}`);
    };
    try {
      const result = run.call(action);
      if (result && typeof result.then === 'function') return result.then(() => {}, failed);
    } catch (err) {
      failed(err);
    }
    return null;
  }

  /**
   * Mount one pin's body.
   * @param {Pin} pin - The pin to show.
   * @private
   */
  _mount(pin) {
    const body = this._body;
    if (!body) return;
    this._hidePlaceholder();

    const type = pinboardItemRegistry.getType(pin.type);
    if (!type) {
      this._renderMissing(pin);
      return;
    }

    let config = pin.config;
    try {
      config = type.normalizeConfig(pin.config) ?? config;
    } catch (err) {
      this._renderError(err);
      return;
    }

    // A retained pin that is still mounted is revealed rather than built again —
    // that is the whole of what retaining one means. A config change is a
    // different thing in the same tab, so that one is rebuilt like any other.
    const kept = this._retained.get(pin.id);
    if (kept) {
      // The kept config may be one the pin wrote in place, spelled in its own
      // key order and before normalization; the same config either way is
      // the same thing in the tab.
      let keptConfig = kept.pin.config;
      try {
        keptConfig = type.normalizeConfig(keptConfig) ?? keptConfig;
      } catch (_) { /* compared as written */ }
      if (canonicalConfig(keptConfig) === canonicalConfig(config)) {
        this._abort = kept.abort;
        this._controller = kept.controller;
        kept.element.hidden = false;
        this._sights.get(kept.abort)?.set('tab', false);
        this._callController(kept.controller, 'show');
        this._restoreScroll(pin);
        return;
      }
      this._dropSlot(pin.id);
    }

    // Every pin is mounted into an element of its own, retained or not, so that
    // one being hidden is never the others being disturbed.
    const slot = document.createElement('div');
    slot.className = 'pinboard-content__slot';
    body.appendChild(slot);

    const abort = new AbortController();
    this._abort = abort;
    this._watchSight(body, abort);
    const mounted = { ...pin, config };
    /** @type {any} */
    let result;
    try {
      result = type.mount(slot, this._pinContext(mounted, abort));
    } catch (err) {
      slot.remove();
      this._abort = null;
      this._renderError(err);
      return;
    }
    this._controller = typeof result === 'function' ? { teardown: result } : (result || null);

    if (type.retainsMount) {
      this._retained.set(pin.id, {
        element: slot,
        controller: this._controller,
        abort,
        pin: mounted,
      });
    } else {
      this._transientSlot = slot;
    }
    this._restoreScroll(pin);
  }

  /**
   * Put the reader back where they were reading, now the body has content.
   * @param {Pin} pin - The pin just shown.
   * @private
   */
  _restoreScroll(pin) {
    const scrollTop = this._scrollTops.get(pin.id);
    if (scrollTop && this._body) this._body.scrollTop = scrollTop;
  }

  /**
   * Call one of a controller's optional lifecycle methods. Best-effort, like
   * everything else an item type is asked to do: one that throws on the way past
   * is logged and stepped over, never allowed to take the board with it.
   * @param {import('juggler/pinboard-item-type').PinController|null} controller - The controller.
   * @param {'hide'|'show'} method - Which to call.
   * @private
   */
  _callController(controller, method) {
    const fn = controller?.[method];
    if (typeof fn !== 'function') return;
    try {
      fn.call(controller);
    } catch (err) {
      const what = method === 'hide' ? 'go off screen' : 'come back';
      console.error(`[Pinboard] Item type failed to ${what}:`, err);
    }
  }

  /**
   * End a retained pin for good: abort its signal, tear its controller down and
   * take its element out of the document. The counterpart to hiding one, and the
   * only thing that undoes a mount.
   * @param {string} pinId - The pin to drop.
   * @private
   */
  _dropSlot(pinId) {
    const kept = this._retained.get(pinId);
    if (!kept) return;
    this._retained.delete(pinId);
    try {
      kept.abort.abort();
    } catch (err) {
      console.error('[Pinboard] Abort failed:', err);
    }
    this._dropNotifyFor(kept.abort.signal);
    try {
      kept.controller?.teardown?.();
    } catch (err) {
      console.error('[Pinboard] Item type failed to tear down:', err);
    }
    kept.element.remove();
    if (this._abort === kept.abort) {
      this._abort = null;
      this._controller = null;
    }
  }

  /**
   * Drop every retained pin. For the cases where nothing may still be running
   * against this board at all — the element leaving the document, or the board
   * losing the conversation it was a view of.
   * @private
   */
  _dropAllSlots() {
    for (const pinId of [...this._retained.keys()]) this._dropSlot(pinId);
  }

  /**
   * End every retained mount while keeping what each hands its next mount. For
   * a board that must stop running its pins without the user having left them:
   * an extension reload replacing the class behind each, or a board with no
   * conversation to be a view of for now. The pins are still on the board, and
   * what they hold — an unsaved edit among it — is still the user's.
   * @returns {void}
   */
  endRetained() {
    for (const [pinId, kept] of [...this._retained]) {
      this._saveViewState(pinId, kept.controller);
      this._dropSlot(pinId);
    }
  }

  /**
   * Say which pins are still on the board, so the ones that have gone can be
   * ended rather than left running out of sight. The board is shared, so a pin
   * may be removed by a viewer that is not this one.
   * @param {Pin[]} pins - The board as it now stands.
   * @returns {void}
   */
  syncPins(pins) {
    const live = new Set(pins.map((pin) => pin.id));
    // A pin pinned again is a new pin, and opens at the top rather than where
    // one that happened to share its id was left.
    for (const pinId of [...this._viewStates.keys()]) {
      if (!live.has(pinId)) this._viewStates.delete(pinId);
    }
    for (const pinId of [...this._retained.keys()]) {
      if (!live.has(pinId)) this._dropSlot(pinId);
    }
  }

  /**
   * The services one mount is handed, built against this board: its snapshot
   * is where they read, its notifications are held while the board is closed,
   * and a move of the snapshot to another thread or conversation is told to
   * them through {@link _viewMoveListeners}.
   * @param {AbortSignal} signal - The mount's signal.
   * @returns {import('juggler/services').Services} The services.
   * @private
   */
  _servicesFor(signal) {
    return createExtensionServices({
      signal,
      session: () => this._session,
      view: () => ({
        projectPath: this._active?.project?.path || '',
        conversationId: this._active?.conversation?.id || '',
        threadId: this._active?.thread?.id ?? null,
      }),
      onViewMove: (listener) => {
        this._viewMoveListeners.add(listener);
        return () => { this._viewMoveListeners.delete(listener); };
      },
      notify: (fn, args, what) => this._notifyPin(fn, args, what),
      coalesce: (fn, what, mount) => this._scheduleNotify(fn, what, mount),
      dropPending: (fn) => this._dropPendingNotify(fn),
    });
  }

  /**
   * The context handed to an item type: the pin, the active snapshot, the host
   * services, a signal that fires when the pin goes away, and the one way it may
   * write anything down.
   *
   * The mount's own AbortController is carried through every service rather than
   * read off the host at subscription time, because several pins are mounted at
   * once and an item type may subscribe long after the call that handed it this
   * context — from a promise it resolved, from a timer. Whichever pin is on
   * screen when that happens is not the question; whose subscription it is, is.
   * @param {Pin} pin - The pin being mounted.
   * @param {AbortController} abort - The mount this context belongs to.
   * @returns {import('juggler/pinboard-item-type').PinContext} The context.
   * @private
   */
  _pinContext(pin, abort) {
    const signal = abort.signal;
    return {
      pin: { id: pin.id, type: pin.type, config: pin.config },
      active: /** @type {PinActiveContext} */ (this._active),
      services: this._servicesFor(signal),
      signal,
      visibility: this._sightFor(abort).api,
      viewState: this._viewStates.get(pin.id),
      updateConfig: async (nextConfig, options) => {
        if (options?.inPlace && !signal.aborted) this._noteInPlaceWrite(pin.id, nextConfig);
        await pinboardStore.updateConfig(pin.id, nextConfig);
      },
      // Only the pin on screen has a toolbar to redraw; a retained one is asked
      // again when it is shown.
      actionsChanged: () => {
        if (!signal.aborted && this._abort === abort && this._controller) {
          this._renderActions();
          this._noteUnsaved();
        }
      },
      descriptionChanged: () => {
        if (!signal.aborted && this._abort === abort && this._controller) this._renderToolbar();
      },
    };
  }

  /**
   * The sight of one mount, made the first time it is asked for: out of sight
   * already for whatever holds now, and ended with the mount's signal.
   * @param {AbortController} abort - The mount.
   * @returns {import('../services/pin-visibility.js').PinSight} Its sight.
   * @private
   */
  _sightFor(abort) {
    const known = this._sights.get(abort);
    if (known) return known;
    /** @type {string[]} */
    const hidden = [];
    if (!this._visible) hidden.push('board');
    if (document.hidden) hidden.push('window');
    const sight = createPinSight({ notify: (fn, args, what) => this._notifyPin(fn, args, what), hidden });
    this._sights.set(abort, sight);
    const end = () => {
      sight.end();
      if (this._sights.get(abort) === sight) this._sights.delete(abort);
    };
    if (abort.signal.aborted) end();
    else abort.signal.addEventListener('abort', end, { once: true });
    return sight;
  }

  /**
   * Watch the board's body in and out of view, for a mount's sight. Delivered
   * only when the browser lays out, so it can put a pin out of sight but never
   * keeps one there that nothing else does: until it reports, the pin counts as
   * in view.
   *
   * The body is watched, not the pin's slot: the body is the scroller the pin is
   * read through, so it stays put while the pin scrolls inside it. The slot is
   * only as tall as the body, and a taller pin overflows it, so scrolling down
   * that pin would carry the slot's box out of view with the pin still on screen.
   * @param {HTMLElement} body - The board's body, which the pin's slot is in.
   * @param {AbortController} abort - The mount.
   * @private
   */
  _watchSight(body, abort) {
    if (typeof IntersectionObserver !== 'function') return;
    const sight = this._sightFor(abort);
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (entry) sight.set('scrolled', !entry.isIntersecting);
    });
    observer.observe(body);
    abort.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }

  /**
   * Write down that the mounted pin has just written `config` and is already
   * showing it, so the store's echo of it is not taken for a change. Recorded
   * before the write goes out, because the echo can arrive before the write's
   * promise settles.
   * @param {string} pinId - The pin that wrote.
   * @param {Record<string, unknown>} config - What it wrote.
   * @private
   */
  _noteInPlaceWrite(pinId, config) {
    if (this._pin?.id === pinId) {
      this._pin = { ...this._pin, config };
      const pending = this._inPlaceWrites.get(pinId) || [];
      pending.push(canonicalConfig(config));
      this._inPlaceWrites.set(pinId, pending);
    }
    const kept = this._retained.get(pinId);
    if (kept) kept.pin = { ...kept.pin, config };
  }

  /**
   * Whether `pin` is the store echoing one of the mounted pin's own in-place
   * writes, consuming that write and every older one if so: writes are applied
   * in order, so an echo of one means every earlier echo has been and gone.
   * @param {Pin} pin - The pin as the store now has it.
   * @returns {boolean} True when it is the pin's own config coming home.
   * @private
   */
  _takeOwnEcho(pin) {
    const pending = this._inPlaceWrites.get(pin.id);
    if (!pending?.length) return false;
    const at = pending.indexOf(canonicalConfig(pin.config));
    if (at < 0) return false;
    pending.splice(0, at + 1);
    return true;
  }

  /**
   * Whether removing a pin would lose work it holds unsaved, by its type's
   * `hasUnsavedChanges` over its view state: the live mount's, asked for now,
   * or the one held for a pin that is not on screen. Best-effort: a type that
   * throws is taken to hold nothing, so it can never stop a removal.
   * @param {{id: string, type: string}} pin - The pin about to be removed.
   * @returns {boolean} True when the user should be asked first.
   */
  hasUnsavedChanges(pin) {
    const type = pinboardItemRegistry.getType(pin.type);
    if (typeof type?.hasUnsavedChanges !== 'function') return false;
    try {
      const controller = this._pin?.id === pin.id ? this._controller : this._retained.get(pin.id)?.controller;
      const state = typeof controller?.saveViewState === 'function'
        ? controller.saveViewState()
        : this._viewStates.get(pin.id);
      return type.hasUnsavedChanges(state) === true;
    } catch (err) {
      console.error(`[Pinboard] Item type "${pin.type}" failed to say whether it holds unsaved work:`, err);
      return false;
    }
  }

  /**
   * Whether a pin's tab marks it as holding unsaved work. For the pin on
   * screen this is what it last said when its actions changed — the moment a
   * pin's unsaved state can change — rather than asked on every redraw of the
   * board, since asking means its view state, which may be a whole document.
   * @param {{id: string, type: string}} pin - A pin on the board.
   * @returns {boolean} True when its tab should say so.
   */
  showsUnsaved(pin) {
    if (this._pin?.id !== pin.id || !this._controller) return this.hasUnsavedChanges(pin);
    if (this._unsavedOnScreen?.id !== pin.id) this._unsavedOnScreen = { id: pin.id, unsaved: this.hasUnsavedChanges(pin) };
    return this._unsavedOnScreen.unsaved;
  }

  /**
   * Ask the pin on screen again whether it holds unsaved work, and tell the
   * board when the answer changed, for its tab to say so.
   * @private
   */
  _noteUnsaved() {
    const pin = this._pin;
    if (!pin) return;
    const unsaved = this.hasUnsavedChanges(pin);
    if (this._unsavedOnScreen?.id === pin.id && this._unsavedOnScreen.unsaved === unsaved) return;
    this._unsavedOnScreen = { id: pin.id, unsaved };
    this.dispatchEvent(new CustomEvent('pinboard-unsaved-change', { detail: { pinId: pin.id }, bubbles: true }));
  }

  /**
   * What removing a pin would stop: the held tasks that belong to it, by the
   * task inventory, and whatever its type's `removalWarning` adds.
   * Best-effort, like hasUnsavedChanges: a type that throws adds nothing, and
   * an inventory that cannot be read names no task.
   * @param {{id: string, type: string}} pin - The pin about to be removed.
   * @returns {Promise<{tasks: string[], warning: string}>} Each task's name,
   *   oldest first, and the type's sentence or ''.
   */
  async whatRemovalStops(pin) {
    const held = await taskInventory.heldByNow(pin.id).catch(() => []);
    const tasks = held.map(taskName);
    let warning = '';
    const type = pinboardItemRegistry.getType(pin.type);
    if (typeof type?.removalWarning === 'function') {
      try {
        const controller = this._pin?.id === pin.id ? this._controller : this._retained.get(pin.id)?.controller;
        const state = typeof controller?.saveViewState === 'function'
          ? controller.saveViewState()
          : this._viewStates.get(pin.id);
        const stored = pinboardStore.get().find((p) => p.id === pin.id);
        const said = type.removalWarning(/** @type {Record<string, unknown>} */ (stored?.config ?? {}), state);
        if (typeof said === 'string') warning = said;
      } catch (err) {
        console.error(`[Pinboard] Item type "${pin.type}" failed to say what removing it would stop:`, err);
      }
    }
    return { tasks, warning };
  }

  /**
   * Name each pin on the board holding work that would be lost with this page,
   * as its tab names it: what a close or quit asks about.
   * @returns {string[]} The pins' titles, in board order.
   */
  unsavedWork() {
    return pinboardStore.get()
      .filter((pin) => this.hasUnsavedChanges(pin))
      .map((pin) => describePin(pin, this._active).title);
  }

  /**
   * Ask a controller on its way out for whatever it wants back on its next
   * mount. Best-effort, like every other call into an item type.
   * @param {string} pinId - The pin being torn down.
   * @param {import('juggler/pinboard-item-type').PinController|null} controller - Its controller.
   * @private
   */
  _saveViewState(pinId, controller) {
    if (typeof controller?.saveViewState !== 'function') return;
    try {
      const state = controller.saveViewState();
      if (state === undefined) this._viewStates.delete(pinId);
      else this._viewStates.set(pinId, state);
    } catch (err) {
      console.error('[Pinboard] Item type failed to save its view state:', err);
    }
  }

  /**
   * Tear down whatever is mounted. Best-effort: an item type that throws on the
   * way out has already been replaced by the time it does.
   * @private
   */
  _unmount() {
    const kept = this._pin ? this._retained.get(this._pin.id) : null;
    if (kept) {
      // Put it away rather than end it. Its signal stays unaborted and its
      // subscriptions stay live, so what happens while it is hidden is still
      // news it will be told — which is the difference between a pin that
      // survives a tab switch and one that merely gets rebuilt quickly.
      this._sights.get(kept.abort)?.set('tab', true);
      this._callController(kept.controller, 'hide');
      kept.element.hidden = true;
    } else {
      // News held for a controller that is going away is news for nobody — but
      // only that controller's, because a retained pin next to it is still
      // listening and its news is still wanted.
      this._dropNotifyFor(this._abort?.signal);
      if (this._pin) this._saveViewState(this._pin.id, this._controller);
      try {
        this._abort?.abort();
      } catch (err) {
        console.error('[Pinboard] Abort failed:', err);
      }
      try {
        this._controller?.teardown?.();
      } catch (err) {
        console.error('[Pinboard] Item type failed to tear down:', err);
      }
      this._transientSlot?.remove();
      this._transientSlot = null;
    }
    if (this._pin) this._inPlaceWrites.delete(this._pin.id);
    this._abort = null;
    this._controller = null;
    this._pin = null;
    this._hidePlaceholder();
    this._actionList = [];
    // The toolbar has been emptied, so whatever it last said is no longer a
    // description of what is drawn — and the next pin's actions must not be
    // mistaken for the ones already there.
    this._actionSignature = '';
    this._closeOverflow?.();
    if (this._actions) {
      this._actions.replaceChildren();
      this._actions.hidden = true;
    }
  }

  /**
   * Nothing is pinned, so the board's body is the add picker's cards, drawn in
   * place: the same cards the `+` opens, since an empty board has nothing better
   * to show than what could go on it.
   * @private
   */
  _renderEmpty() {
    if (!this._placeholder || !this._active) return;
    const empty = document.createElement('div');
    empty.className = 'pinboard-empty';
    const { root } = buildPickerCards({
      active: this._active,
      inline: true,
      onPick: (typeId) => this.dispatchEvent(new CustomEvent('pinboard-pick', { detail: { typeId }, bubbles: true })),
      onShow: (pinId) => this.dispatchEvent(new CustomEvent('pinboard-select', { detail: { pinId }, bubbles: true })),
    });
    empty.appendChild(root);
    this._showPlaceholder(empty);
  }

  /**
   * Draw one of the host's own states in the pin's place. It goes in an element
   * of its own so that retained pins, which are hidden rather than removed, are
   * still there when the board has something to show again.
   * @param {HTMLElement} content - What to show.
   * @private
   */
  _showPlaceholder(content) {
    if (!this._placeholder) return;
    this._placeholder.replaceChildren(content);
    this._placeholder.hidden = false;
  }

  /**
   * Take the placeholder down and let go of what it was holding.
   * @private
   */
  _hidePlaceholder() {
    if (!this._placeholder) return;
    this._placeholder.replaceChildren();
    this._placeholder.hidden = true;
  }

  /**
   * A pin whose item type no enabled extension provides. The pin stays, and so
   * does its config — re-enabling the extension brings it back as it was.
   * @param {Pin} pin - The orphaned pin.
   * @private
   */
  _renderMissing(pin) {
    if (!this._placeholder) return;
    const missing = document.createElement('div');
    missing.className = 'pinboard-placeholder';
    const line = document.createElement('p');
    line.className = 'pinboard-placeholder__line';
    line.textContent = t('Nothing provides "{type}".', { type: pin.type });
    const note = document.createElement('p');
    note.className = 'pinboard-placeholder__note';
    note.textContent = t('The pin keeps its settings until you remove it.');
    missing.append(line, note);
    this._showPlaceholder(missing);
  }

  /**
   * An item type that failed. The lead goes above the error, never in place of it.
   *
   * The controller goes with it: something that threw on the way through is in no
   * position to be offering the toolbar actions it advertised a moment ago, and a
   * button that cannot work is worse than no button.
   * @param {unknown} err - What was thrown.
   * @private
   */
  _renderError(err) {
    if (!this._placeholder) return;
    console.error('[Pinboard] Item type failed:', err);
    // A retained pin that has thrown is dropped outright rather than kept: what
    // retention protects is a thing still working, and this one has said it is
    // not. Dropping it takes its element and its subscriptions with it.
    if (this._pin && this._retained.has(this._pin.id)) {
      this._dropSlot(this._pin.id);
    } else {
      try {
        this._controller?.teardown?.();
      } catch (teardownErr) {
        console.error('[Pinboard] Item type failed to tear down after an error:', teardownErr);
      }
      this._transientSlot?.remove();
      this._transientSlot = null;
    }
    this._controller = null;
    this._renderActions();
    const shell = document.createElement('div');
    shell.className = 'pinboard-placeholder';
    const line = document.createElement('p');
    line.className = 'pinboard-placeholder__line';
    line.textContent = t("Couldn't show this pin.");
    const detail = document.createElement('pre');
    detail.className = 'pinboard-placeholder__error';
    detail.textContent = extractErrorMessage(err);
    shell.append(line, detail);
    this._showPlaceholder(shell);
  }
}

/**
 * What the chrome says about a pin and how it draws it. The words are the item
 * type's `describe()`; the look is the type's manifest (services/pin-look.js),
 * which a pin may override for its glyph alone.
 * @typedef {import('juggler/pinboard-item-type').PinDescription & {
 *   icon: string, colour: string, section: string
 * }} DescribedPin
 */

/**
 * What the chrome should say about a pin — the item type's own words where it has
 * an opinion, and the bare type id where nothing is left to ask. A title that is
 * the type's English manifest name (the SDK's default describe(), and the
 * fallback here) is translated in its extension's catalogue; any other title is
 * the type's own — already translated, or data such as a file name.
 * @param {Pin} pin - The pin.
 * @param {PinActiveContext|null} active - The active-context snapshot.
 * @returns {DescribedPin} Title, subtitle and badge, and the glyph, colour and section.
 */
export function describePin(pin, active) {
  const type = pinboardItemRegistry.getType(pin.type);
  const look = pinTypeLook(type);
  if (!type) return { title: pin.type, ...look };
  /** @type {import('juggler/pinboard-item-type').PinDescription|null} */
  let words = null;
  try {
    const described = type.describe(pin.config, /** @type {PinActiveContext} */ (active));
    if (described && typeof described.title === 'string' && described.title) {
      words = described.title === type.name
        ? { ...described, title: capabilityLabel(type.name, pin.type, pinboardItemRegistry) }
        : described;
    }
  } catch (err) {
    console.error(`[Pinboard] Item type "${pin.type}" failed to describe a pin:`, err);
  }
  if (!words) words = { title: capabilityLabel(type.name, pin.type, pinboardItemRegistry) };
  const own = typeof words.icon === 'string' ? words.icon.trim() : '';
  return { ...words, ...look, icon: own || look.icon };
}

customElements.define('pinboard-content', PinboardContent);

// The half of the extension services only the view can carry out: pointing the
// columns at something, the workspace dialogs, and putting text in a composer.
registerServicesView({
  revealInConversation,
  resolveToolTarget,
  showConversation,
  pasteIntoThreadComposer: (thread, text) => pasteIntoComposer(composerForThread(thread), text),
  composerFor: draftBoxFor,
  composeForThread,
  openWorkspaceCreate,
  carryOutWorkspaceFinish,
});
