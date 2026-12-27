//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-panel> — the board itself: the list of pins, and the active pin
 * beside it. Docked, the list is the rail down the board's left edge
 * (components/pinboard-rail.js), which also carries the controls that put the
 * board away; in a board window it is a row of tabs in the window's title bar.
 * It is the only piece that reads
 * both the shared board and this viewer's view of it, and it routes every edit
 * through the host service rather than the store, so dedupe, reveal and the
 * status line all happen in one place.
 *
 * The panel also resolves the active-context snapshot — the project, the visible
 * conversation, the thread being read — and hands it down. Item types never walk
 * session internals to find that out for themselves.
 *
 * A detached board resolves the same snapshot from the same session, with one
 * substitution: the conversation is the one named in its URL rather than the one
 * this viewer happens to be showing, and the thread is that conversation's root.
 * A board is a window onto one conversation and stays there — which is what makes
 * it worth leaving open on work that takes a while — so nothing it shows depends
 * on the window it was detached from still existing, or still being anywhere near
 * the conversation it was detached from.
 * @module components/pinboard-panel
 */

import JugglerElement from './juggler-element.js';
import pinboardStore from '../services/pinboard-store.js';
import { taskInventory } from '../services/extension-services.js';
import pinboardView from '../services/pinboard-view.js';
import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import { REGISTRIES_RELOADED } from '../registries/reload-registries.js';
import { whenRegistriesReady } from '../registries/registry-ready.js';
import { THREAD_FOCUS_CHANGED } from './conversation-tab.js';
import { isEditableTarget } from '../services/key-shortcut-manager.js';
import { extractErrorMessage } from '../../sdk/lib/error-utils.js';
import { t, markForTranslation } from '../../sdk/lib/i18n.js';
import { setupHeaderOverflowMenu } from '../utils/header-overflow-menu.js';
import { updateBoardWindowTitle } from '../utils/window-title.js';
import { openAddPicker } from './pinboard-add-picker.js';
import { showConfirm } from './modal-dialog.js';
import { describePin, revealInConversation, composeForThread, draftForThread, draftBoxFor, showConversation } from './pinboard-content.js';
import { draftInto, draftInNewConversation, savedDraftIsEmpty } from '../services/composer-draft.js';
import { visibleWorkspaceId } from '../services/visible-workspace.js';
import { closeThisWindow, isDesktopWindow } from '../../sdk/lib/window-control.js';
import { ownerLink, satelliteLink, canLinkBoards, onLinkAvailability, frameHintOf } from '../services/pinboard-link.js';
import { isPinboardView, boardConversationId, ownerViewerId } from '../utils/view-mode.js';
import { displayConversationName } from '../model/conversation-naming.js';
import { focusedThreadItemId } from '../services/nearest-context-item.js';
import { basename } from '../../sdk/lib/path-containment.js';
import { flushEditRecovery } from '../services/edit-recovery.js';
import './pinboard-tabbar.js';
import './pinboard-rail.js';
import './pinboard-mobile-bar.js';
import './pinboard-content.js';

/** @typedef {import('juggler/pinboard-item-type').PinActiveContext} PinActiveContext */

/**
 * What the status line says when a board's draft could not go in this
 * window's message box. Said here because this is where the box is; the board
 * that asked has already told its reader the text went to this window.
 * @param {import('../services/composer-draft.js').DraftRefusal} reason - Why it didn't.
 * @returns {string} The status line.
 */
function draftRefusalStatus(reason) {
  switch (reason) {
    case 'busy': return t("Didn't put that in the message box: a turn is running there, and sending it would join that turn.");
    case 'not-empty': return t("Didn't put that in the message box: it already has text in it.");
    default: return t("Couldn't put that in the message box: this window shows no box for it.");
  }
}

/**
 * The question asked before removing a pin that something is running behind:
 * the held tasks that belong to it, each on a line of its own as a quit names
 * them, then what its type adds, then — if it also holds an unsaved edit —
 * that too, so one question covers everything the removal would cost.
 * @param {{tasks: string[], warning: string}} stops - What removing it would stop.
 * @param {boolean} unsaved - Whether it also holds unsaved changes.
 * @returns {string} The question's body.
 */
function removalQuestion(stops, unsaved) {
  const parts = [];
  if (stops.tasks.length) {
    const said = t('{n, plural, one {A task is still running in it. Closing it will stop it.} other {# tasks are still running in it. Closing it will stop them.}}', { n: stops.tasks.length });
    parts.push(`${said}\n${stops.tasks.map((name) => `• ${name}`).join('\n')}`);
  }
  if (stops.warning) parts.push(stops.warning);
  if (unsaved) parts.push(t('It also has unsaved changes, which closing it will lose.'));
  return parts.join('\n\n');
}

class PinboardPanel extends JugglerElement {
  constructor() {
    super();
    /** @type {import('../model/session.js').default|null} @private */
    this._session = null;
    /** @type {(() => void)|null} @private */
    this._unsubscribeSession = null;
    /** @type {any} @private The list of pins: the rail's, or the title bar's. */
    this._tabbar = null;
    /** @type {any} @private The docked board's rail; null in a board window. */
    this._rail = null;
    /** @type {any} @private The docked board's bar on a phone; null in a board window. */
    this._mobileBar = null;
    /** @type {HTMLButtonElement|null} @private A board window's `+`, in its title bar. */
    this._boardAddButton = null;
    /** @type {HTMLElement[]} @private What a board window puts in its title bar. */
    this._titleParts = [];
    /** @type {HTMLButtonElement|null} @private A board window's `⋯`, in its title bar. */
    this._boardMoreButton = null;
    /** @type {boolean} @private Whether a board window's theme, zoom and border are in its `⋯` rather than its row. */
    this._controlsFolded = false;
    /** @type {() => boolean} @private Whether the `⋯` leaves out its Go to conversation row. */
    this._goRowOmitted = () => true;
    /** @type {string|null} @private The title this board window last asked its native window for. */
    this._windowTitle = null;
    /** @type {string} @private What that title was made from, to spot a real change. */
    this._windowTitleKey = '';
    /** @type {any} @private */
    this._content = null;
    /** @type {HTMLElement|null} @private */
    this._status = null;
    /** @type {(() => void)|null} @private The open add picker's close fn. */
    this._closePicker = null;
    /** @type {string} @private The last snapshot rendered, to spot a real change. */
    this._contextJson = '';
    /** @type {HTMLElement|null} @private Stands in for the board while there is none. */
    this._placeholder = null;
    /**
     * How far a detached board has got with the conversation named in its URL:
     * 'opening' until the session has been asked for it, then 'ready' — with
     * that conversation, or as a view of the project once it has gone — or
     * 'missing', for a board left with nothing to show. A board that guessed
     * instead of waiting would draw an empty Plan, no changed files and no
     * running tasks over a conversation that is merely still loading — and would
     * look right doing it.
     * @type {'opening'|'ready'|'missing'} @private
     */
    this._boardState = 'opening';
    /**
     * Whether this board has dealt with losing its conversation. Once: every
     * later deletion in the project arrives as the same event, and a board the
     * user has since emptied by hand is not to be closed by one of those.
     * @type {boolean} @private
     */
    this._conversationLost = false;
    /**
     * What the conversation this board is a view of was called, kept from the
     * last time there was one to ask. A deleted conversation cannot be asked its
     * name, and which one has gone is the whole of what the window can still
     * usefully say.
     * @type {string} @private
     */
    this._boardTitle = '';
  }

  connectedCallback() {
    this._build();
    this.addCleanup(pinboardStore.subscribe(() => this.render()));
    this.addCleanup(pinboardView.subscribe(() => this.render()));
    // A hot-reloaded extension is a different class: everything mounted against
    // the old one has to come down before anything is mounted against the new.
    this.onDocument(REGISTRIES_RELOADED, () => this._remount());
    // Column selection is not session state, so this is the only notice the
    // board gets that the user has moved into or out of a sub-thread.
    this.onDocument(THREAD_FOCUS_CHANGED, () => this.render());
    // What each pin has running is drawn on its tab and in its toolbar, so the
    // task inventory is listened to for as long as the board is here.
    this.addCleanup(taskInventory.watch(() => this.render()));
    // A board has no columns, so pointing at a thread is something it asks the
    // window it was detached from to do. That is all the link is for now, and it
    // is why a board with no owner left is a board that still works.
    if (isPinboardView()) {
      satelliteLink.start();
    } else {
      this._restoreBoards();
    }
    this.render();
  }

  /**
   * Reopen the boards that were open when Juggler was last shut.
   *
   * It happens here, in the page, because a board is opened by a viewer and
   * addressed to one. The viewer id is minted by the browser into sessionStorage
   * and does not outlive the process, so the owner recorded with a board last
   * run reaches nobody this run — and only a live window knows its own id.
   * Reopening from a window is therefore not a workaround: it is the only place
   * an owner exists at all.
   *
   * The id arrives on the session frame, always later than this element
   * upgrades, so this waits for it rather than sampling it once and getting the
   * empty answer every time. The server withholds a board that has a window, or
   * that another window still connected is opening, so every main window of a
   * project can ask and a board is opened once.
   * @private
   */
  _restoreBoards() {
    let asked = false;
    this.addCleanup(onLinkAvailability(() => {
      if (asked || !canLinkBoards()) return;
      asked = true;
      void ownerLink.restoreBoards();
    }));
  }

  /**
   * Read in the conversation this board is a view of.
   *
   * The await is load-bearing. `getConversation` answers with a live but empty
   * conversation for one this viewer has never opened, and an empty transcript
   * is indistinguishable from an empty conversation. `switchConversation` is
   * deliberately not how this is done: it saves the session, and the session's
   * active conversation is the one every future viewer of this project opens on
   * — a board is a second view of a conversation, not a vote for it.
   * @returns {Promise<void>}
   * @private
   */
  async _openBoardConversation() {
    const conversationId = boardConversationId();
    const session = /** @type {any} */ (this._session);
    if (!session) {
      this._boardState = 'missing';
      this.render();
      return;
    }
    if (!conversationId) {
      this._boardState = 'ready';
      void this._loseConversation();
      this.render();
      return;
    }
    if (typeof session.ensureConversationLoaded === 'function') {
      try {
        await session.ensureConversationLoaded(conversationId);
      } catch (err) {
        console.error('[Pinboard] Could not read the conversation this board is a view of:', err);
      }
    }
    this._boardState = 'ready';
    // Gone while this window was shut, or removed from the project by hand: the
    // same loss as a delete seen live, met the same way.
    if (!session.getConversation?.(conversationId)) void this._loseConversation();
    this.render();
  }

  /**
   * Go on without the conversation this board was a view of.
   *
   * A board's window is often about the project rather than the conversation —
   * Git, a file, the running tasks — so losing the conversation takes only the
   * tabs whose type cannot be shown without one, and the window stays as a view
   * of the project. A board that has nothing left says which conversation has
   * gone and asks to be closed. The order matters there — a window that cannot
   * be closed from script, a browser tab the user opened themselves, keeps that
   * message rather than an empty board.
   *
   * What a pin's type needs is the registry's to say, so this waits for the
   * registry and the board both; a failed edit leaves the board as it was, with
   * the complaint on its status line, rather than closing on a guess.
   * @returns {Promise<void>}
   * @private
   */
  async _loseConversation() {
    if (this._conversationLost) return;
    this._conversationLost = true;
    await whenRegistriesReady();
    if (!pinboardStore.isLoaded()) {
      try {
        await pinboardStore.load();
      } catch (err) {
        console.error('[Pinboard] Could not read the board its conversation left behind:', err);
        return;
      }
    }
    const left = await pinboardView.dropConversationPins();
    if (!left || left.length) return;
    this._boardState = 'missing';
    this.render();
    closeThisWindow();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._closePicker?.();
    this._closePicker = null;
    this._unsubscribeSession?.();
    this._unsubscribeSession = null;
  }

  /**
   * Supply the session the active-context snapshot is read from.
   * @param {import('../model/session.js').default} session - The viewer's session.
   * @returns {void}
   */
  setSession(session) {
    if (this._session === session) return;
    this._unsubscribeSession?.();
    this._session = session;
    this._content?.setSession(session);
    // The session arrives after the element is built, so this is the first
    // moment a board can go looking for the conversation it exists to show.
    if (isPinboardView() && session) void this._openBoardConversation();
    this._unsubscribeSession = session
      ? session.subscribe((event) => {
        switch (event.type) {
          case 'session:loaded':
          case 'conversation:switched':
          case 'conversation:renamed':
          case 'conversation:created':
            this.render();
            break;
          case 'conversation:deleted':
            // The session is asked rather than the event: deleting and binning
            // both arrive as this, and both have already taken the conversation
            // out of the session by the time they do. A board still opening finds
            // out for itself once it has asked.
            if (isPinboardView() && this._boardState === 'ready'
              && !session.getConversation(boardConversationId())) {
              void this._loseConversation();
            }
            this.render();
            break;
          default:
            break;
        }
      })
      : null;
    this.render();
  }

  /**
   * Move focus into the board, so Escape and the Back button have somewhere to
   * dismiss from and the keyboard is already here.
   *
   * The pin's body, not the selected tab. A tab is a control, and focusing one
   * rings it: WebKit treats a programmatic focus as keyboard-driven, so opening
   * the board with the pointer drew a focus ring nobody had asked for. The body
   * is a region — focusable, not a tab stop, and deliberately unringed — so
   * focus arrives with nothing selected, and Tab from there still reaches the
   * strip for anyone who wants it.
   * @returns {void}
   */
  focusInto() {
    this._content?.focusBody();
  }

  /**
   * A pin's row in the Ctrl+Tab list: named, and badged, as its tab is.
   * @param {string} pinId - The pin.
   * @returns {import('./recent-tab-switcher.js').RecentTabRow} The row.
   */
  recentTabRow(pinId) {
    const pin = pinboardStore.getPin(pinId);
    if (!pin) return { name: pinId, place: '' };
    const described = describePin(pin, this._activeContext());
    return { name: described.title, place: described.badge || '' };
  }

  /**
   * The keys the board answers to while it has focus, and the rules about whose
   * they are.
   *
   * Three places a keystroke can come from, and the board owns less of the
   * keyboard the further in it is:
   *
   * - the region (the tab panel itself, which is where focus lands on opening):
   *   ←/→ step along the tabs, ↑/↓ and the Page/Home/End keys scroll the pin,
   *   Return goes into it. Nothing is being read or edited here, so the board
   *   may have the lot.
   * - inside the pin: the pin's, apart from ←/→ — a stepped-through pin that
   *   drew a list of buttons should not strand the reader on the last of them —
   *   and Escape, which is the way back out to the region. A pin that wants
   *   either says so by handling the key itself: this stands down for anything
   *   already handled, and for anything typed into a text field.
   * - the tab strip: its own, in full. It runs the ARIA tablist behaviour, and
   *   what reaches here from it is a key it did not want.
   *
   * Everything chorded belongs to the shell, which hears it wherever focus is.
   * @param {KeyboardEvent} e - The keydown.
   * @private
   */
  _onKeyDown(e) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const content = this._content;
    if (!content) return;
    const target = e.target;
    const inPin = content.isInsidePin(target);

    if (e.key === 'Escape') {
      // From the region, Escape is the board's own dismissal and is left to it.
      if (!inPin) return;
      content.focusRegion();
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (isEditableTarget(target)) return;
    if (this._tabbar?.contains(/** @type {Node} */ (target))) return;
    const onRegion = target === content;
    if (!onRegion && !inPin) return;

    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const before = pinboardView.getActivePinId();
        const now = pinboardView.selectRelative(e.key === 'ArrowLeft' ? -1 : 1);
        // Showing another pin unmounts the one the keystroke came from, so focus
        // would fall to the document and the press after this would reach
        // nothing at all. It goes to the region and stops there: taking the new
        // pin's entry point would hand the next arrow to whatever that is.
        if (now !== before) content.focusRegion();
        break;
      }
      case 'ArrowUp':
      case 'ArrowDown':
        // Only from the region. Deeper in, the pin's own scroll box is an
        // ancestor of what is focused and the browser is already doing this.
        if (!onRegion || !content.scrollPin('line', e.key === 'ArrowUp' ? -1 : 1)) return;
        break;
      case 'PageUp':
      case 'PageDown':
        if (!onRegion || !content.scrollPin('page', e.key === 'PageUp' ? -1 : 1)) return;
        break;
      case 'Home':
      case 'End':
        // The ends of the pin, not the ends of the board: this is a scroll box
        // with focus in it, and the strip's own Home/End still name tabs.
        if (!onRegion || !content.scrollPin('edge', e.key === 'Home' ? -1 : 1)) return;
        break;
      case 'Enter':
        if (!onRegion || !content.enterPin()) return;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /**
   * Build the board once: the list of pins, and the column the active pin goes in.
   * @private
   */
  _build() {
    if (this._tabbar) return;

    const content = document.createElement('pinboard-content');

    const placeholder = document.createElement('div');
    placeholder.className = 'pinboard-placeholder';
    placeholder.hidden = true;

    const status = document.createElement('div');
    status.className = 'pinboard-panel__status';
    status.setAttribute('role', 'status');
    status.hidden = true;

    const main = document.createElement('div');
    main.className = 'pinboard-panel__main';
    main.append(content, placeholder, status);

    if (isPinboardView()) {
      // A board window has no rail: the window frame is the chrome, and its
      // title bar is where the tabs go. Hide and Pop out mean nothing there — a
      // board in a window has nothing to pop out of, and putting it away is the
      // window's own close button.
      this._buildTitleBar();
      this.append(main);
      this._mountTitleBar();
    } else {
      const rail = /** @type {any} */ (document.createElement('pinboard-rail'));
      rail.setAttribute('data-help-anchor', 'pinboard-rail');
      // On a phone the rail gives way to a bar across the top; CSS decides
      // which shows, at the breakpoint that gives the board the whole width.
      const mobileBar = /** @type {any} */ (document.createElement('pinboard-mobile-bar'));
      main.prepend(mobileBar);
      this.append(rail, main);
      this._rail = rail;
      this._mobileBar = mobileBar;
      this.on(this, 'pinboard-step', (e) => {
        pinboardView.selectRelative(/** @type {CustomEvent} */ (e).detail.delta);
      });
      this._tabbar = rail.tabbar;
      // A viewer nothing can address — a peer-to-peer one, whose channel opens
      // with no request to carry an id — could not be followed by the board it
      // opened. Whether this viewer has an address is not yet known here: the
      // id arrives on the session frame, and this runs while the page is still
      // being parsed. So Pop out is offered once the answer is in.
      this._syncPopOut();
      this.addCleanup(onLinkAvailability(() => this._syncPopOut()));
      this.on(this, 'pinboard-hide', () => pinboardView.close());
      this.on(this, 'pinboard-popout', () => { void this._popOut(); });
    }
    this._content = content;
    this._placeholder = placeholder;
    this._status = status;
    // setSession can land before this element is connected, so hand over
    // whatever is already held rather than relying on that call's own push.
    /** @type {any} */ (content).setSession(this._session);

    /** @type {Record<string, (e: Event) => void>} */
    const tabEvents = {
      'pinboard-select': (e) => {
        pinboardView.setActivePin(/** @type {CustomEvent} */ (e).detail.pinId);
      },
      'pinboard-remove': (e) => {
        void this._removePin(/** @type {CustomEvent} */ (e).detail.pinId);
      },
      'pinboard-move': (e) => {
        const { pinId, index } = /** @type {CustomEvent} */ (e).detail;
        const bounded = Math.max(0, Math.min(pinboardStore.get().length - 1, index));
        void pinboardView.move(pinId, bounded);
      },
    };
    for (const [type, handle] of Object.entries(tabEvents)) {
      this.on(this, type, handle);
      // A board window's tabs live in the window's title bar, outside this
      // element, so what they report is heard where it is said — and stopped
      // there, for the case where there is no title bar and they are in here.
      if (isPinboardView()) {
        this.on(this._tabbar, type, (e) => {
          e.stopPropagation();
          handle(e);
        });
      }
    }
    this.on(this, 'pinboard-add', (e) => this._openPicker(/** @type {CustomEvent} */ (e).detail?.anchor || null));
    // A card the empty board draws in place of a pin.
    this.on(this, 'pinboard-pick', (e) => { void this._add(/** @type {CustomEvent} */ (e).detail.typeId); });
    // A pin started or stopped holding unsaved work: its tab says so.
    this.on(this, 'pinboard-unsaved-change', () => this.render());

    // On the panel rather than the document, which is the whole of how the board
    // and its pins share a keyboard: a pin's own handler sits deeper in the tree,
    // so it runs first and takes what it wants before this ever sees it.
    this.on(this, 'keydown', (e) => this._onKeyDown(/** @type {KeyboardEvent} */ (e)));

    // The other half of a detached board lives here: this viewer carries out the
    // reveals its boards send back. It is registered whether or not this
    // viewer's own board is open — a board has to keep working while the window
    // it was detached from has the overlay shut.
    if (!isPinboardView()) {
      ownerLink.serve({
        onReveal: (target) => { void this._revealForBoard(target); },
        onSelect: (conversationId) => { void this._showConversationForBoard(conversationId); },
        onCompose: (compose) => { void this._composeForBoard(compose); },
      });
    }
  }

  /**
   * Bring this window forward on the conversation a board named.
   *
   * A board stays on the conversation it was opened for while this window goes
   * wherever the user goes, so the two disagreeing is the ordinary case and not
   * a mistake to refuse.
   *
   * This is the one place a board may set which conversation is active, and it
   * is set here for the reason the rest of the file avoids doing it: the user
   * asked for this conversation, so recording it as the one they are on is what
   * they meant, not a side effect of a board having been opened.
   * @param {string} conversationId - The conversation the board is a view of.
   * @returns {Promise<boolean>} False when a switch was called for and did not
   *   happen, so there is no point going on to point at anything. A conversation
   *   this viewer does not have is not a failure — there was nothing to switch to.
   * @private
   */
  async _showConversationForBoard(conversationId) {
    return showConversation(this._session, conversationId);
  }

  /**
   * Carry out one board's reveal in this window's columns. Being pointed at
   * something is a request to go and look at it: show the conversation the board
   * names, then point.
   * @param {{kind: string, id: string|null, thread?: string|null, conversation: string}} target - What to reveal.
   * @returns {Promise<void>}
   * @private
   */
  async _revealForBoard(target) {
    if (!(await this._showConversationForBoard(target.conversation))) return;
    revealInConversation(target);
  }

  /**
   * Put a board's text in this window's prompt, on the thread it names.
   *
   * The conversation is shown first for the reason a reveal shows it: text in a
   * box nobody can see is worse than no text, and the box it goes in has to be the
   * one for the thread the board was reading — not whatever this window happened
   * to be looking at. {@link composeForThread} then does exactly what it does for
   * a board sharing a window, including sending the message when that thread has
   * no box on screen, so the feedback is never silently dropped — unless it is
   * a `draft`, text a link offered rather than the user's own. That goes only
   * in an empty box on an idle thread ({@link draftForThread}), or a new
   * conversation's when the board asks for one, and is reported here, not
   * sent, when it can't go in. The board checked what it could see; this is
   * the check against the box itself.
   * @param {{text: string, conversation: string, thread: string|null, draft?: boolean, newConversation?: boolean}} compose - What to put where.
   * @returns {Promise<void>}
   * @private
   */
  async _composeForBoard({ text, conversation: conversationId, thread: threadItemId, draft = false, newConversation = false }) {
    if (draft && newConversation) {
      const view = { showConversation, composerFor: draftBoxFor };
      const reason = await draftInNewConversation(this._session, text, view, visibleWorkspaceId() || '');
      if (reason) pinboardView.setStatus(draftRefusalStatus(reason));
      return;
    }
    /** @returns {any} The thread the board names, or null when this window has no such conversation. */
    const threadNamed = () => {
      const conversation = /** @type {any} */ (this._session)?.getConversation?.(conversationId);
      if (!conversation) return null;
      try {
        return conversation.resolveMessageThread(threadItemId ?? null);
      } catch {
        // A thread id this window cannot resolve — the board is reading something
        // that has since gone. The root is still the right place for the words.
        return conversation.rootMessageThread;
      }
    };
    // A draft that cannot go in, by what the thread has saved, does not move
    // this window to a conversation only to say so.
    const before = draft ? threadNamed() : null;
    if (before) {
      const reason = draftInto(before, text, { isEmpty: () => savedDraftIsEmpty(before), put: () => {} });
      if (reason) {
        pinboardView.setStatus(draftRefusalStatus(reason));
        return;
      }
    }
    if (!(await this._showConversationForBoard(conversationId))) return;
    const thread = threadNamed();
    if (!thread) return;
    if (draft) {
      const reason = draftForThread(thread, text);
      if (reason) pinboardView.setStatus(draftRefusalStatus(reason));
      return;
    }
    try {
      await composeForThread(thread, text);
    } catch (err) {
      console.error('[Pinboard] Could not put a board\'s text in the prompt:', err);
      pinboardView.setStatus(t("Couldn't put the board's text in the prompt: {error}", { error: extractErrorMessage(err) }));
    }
  }

  /**
   * Build what a board window puts in its title bar: the tabs as one row, the
   * `+`, and a `⋯` for what the row has no room for.
   *
   * A board window is read where the window that opened it is not — the other
   * screen, the other light, the other distance — so it keeps the controls that
   * answer to that: theme, zoom and the window border. They are the header's
   * own buttons, at the end of the row while there is room for them beside the
   * tabs' names ({@link PinboardPanel#_fitTitleBar}). When there is not, they
   * fold into the `⋯`, which is the header's own overflow menu
   * (utils/header-overflow-menu.js): lent into it while it is open and handed
   * back after, so their handlers, their state and their tooltips go with them.
   *
   * Its first row goes to the conversation this window is a view of, which is
   * the whole of the conversation one window away. It is left out where there is
   * no window to send it to, or where that window cannot be brought forward — a
   * board restored after its opener closed, a viewer nothing can address, or
   * browser tabs, which cannot raise one another — rather than being a row that
   * quietly does nothing.
   * @private
   */
  _buildTitleBar() {
    const tabbar = document.createElement('pinboard-tabbar');
    tabbar.setAttribute('orientation', 'horizontal');
    this._tabbar = tabbar;

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'app-header__board-add';
    add.title = t('Add a pin');
    add.setAttribute('aria-label', t('Add a pin'));
    add.setAttribute('aria-haspopup', 'menu');
    add.setAttribute('aria-expanded', 'false');
    add.innerHTML = '<span class="icon-plus" aria-hidden="true"></span>';
    this.on(add, 'click', () => this._openPicker());
    this._boardAddButton = add;

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'app-header__board-more';
    more.title = t('Go to conversation · theme · zoom · window border');
    more.setAttribute('aria-label', t('More controls'));
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.innerHTML = '<span class="icon-more-horiz" aria-hidden="true"></span>';
    // The desktop app raises the window it is pointed at; a browser tab can
    // only ask, and a browser declining to raise a tab nobody clicked on is
    // within its rights — so in a tab the ask would land where nobody sees it.
    this._goRowOmitted = () => !(isDesktopWindow() && !!ownerViewerId() && canLinkBoards() && !!this._boardTitle);
    const menu = setupHeaderOverflowMenu(more, [{
      label: markForTranslation('Go to conversation'),
      run: () => satelliteLink.selectConversation(boardConversationId()),
      omit: () => this._goRowOmitted(),
    }], {
      // Only what the row has folded away: a control still in the row is
      // already where it can be pressed.
      controls: () => (this._controlsFolded ? /** @type {HTMLElement[]} */ (['#theme-button', '#header-zoom', 'window-border-button']
        .map((sel) => document.querySelector(sel))
        .filter(Boolean)) : []),
    });
    this.addCleanup(() => menu.dispose());
    this._boardMoreButton = more;

    // The room the row has changes with the window and with the zoom, and
    // either can move the controls into the `⋯` or bring them back.
    if (typeof ResizeObserver === 'function') {
      const resize = new ResizeObserver(() => this._fitTitleBar());
      resize.observe(document.querySelector('.app-header') || document.documentElement);
      this.addCleanup(() => resize.disconnect());
    }
    // Whether there is a way back to the conversation is learnt after the board
    // is drawn, and it decides whether a `⋯` with no folded controls is shown.
    this.addCleanup(onLinkAvailability(() => this._fitTitleBar()));

    this._titleParts = [tabbar, add, more];
  }

  /**
   * Share a board window's title bar between its tabs and its controls. The
   * tabs' names come first: theme, zoom and the border stay in the row only
   * while every tab still fits with its name beside them, and otherwise fold
   * into the `⋯`. The `⋯` is shown only while it holds something — the folded
   * controls, or the way back to the conversation.
   *
   * Tried with the controls in the row every time rather than from wherever
   * they were last, so a row that folded them when it was narrow takes them
   * back once it is wide again.
   * @private
   */
  _fitTitleBar() {
    const tabbar = this._tabbar;
    const more = this._boardMoreButton;
    if (!isPinboardView() || !tabbar || !more) return;
    const actions = document.querySelector('header-actions');
    const setFolded = (/** @type {boolean} */ folded) => {
      this._controlsFolded = folded;
      actions?.classList.toggle('is-board-folded', folded);
      more.hidden = tabbar.hidden || (!folded && this._goRowOmitted());
    };
    // With no tabs on show — the board is still loading, or cannot be shown —
    // there is nothing to make room for.
    setFolded(false);
    if (tabbar.hidden || !actions) return;
    if (!tabbar.fit()) {
      setFolded(true);
      tabbar.fit();
    }
  }

  /**
   * Name this board window after the pin it is showing, so the Window menu and
   * the window switcher list it by what is in it rather than as a second copy
   * of the main window's name. Asked for only when it changes: most renders
   * show the same pin.
   * @param {string} pinTitle - The selected pin's name, or '' for none.
   * @param {string} projectPath - The project.
   * @private
   */
  _titleWindow(pinTitle, projectPath) {
    const key = `${pinTitle}\u0000${projectPath}`;
    if (key === this._windowTitleKey) return;
    this._windowTitleKey = key;
    this._windowTitle = updateBoardWindowTitle(pinTitle, projectPath);
  }

  /**
   * Put the title bar's parts where they go: the window header's slot when the
   * page has one, else the top of the board itself, so a board shown anywhere
   * else still has its tabs.
   * @private
   */
  _mountTitleBar() {
    const parts = this._titleParts;
    const first = parts[0];
    if (!first) return;
    const slot = document.getElementById('board-title');
    if (slot) {
      if (first.parentElement !== slot) slot.replaceChildren(...parts);
    } else if (first.parentElement !== this) {
      this.prepend(...parts);
    }
  }

  /**
   * Offer Pop-out exactly when a board opened from here could find its way back.
   * @private
   */
  _syncPopOut() {
    this._rail?.setPopOutOffered(canLinkBoards());
  }

  /**
   * Show the rail's dock toggle in the state the shell has the board in. The
   * shell decides; the toggle only reports a click (`pinboard-dock`).
   * @param {{offered: boolean, docked: boolean}} docking - Whether docking is
   *   possible here, and whether the board is docked.
   * @returns {void}
   */
  setDocking(docking) {
    this._rail?.setDocking(docking);
  }

  /**
   * Open this board again in a window of its own, on the pin being read and the
   * conversation being shown, and put the overlay away behind it.
   *
   * The conversation is taken here, at the moment of the click, and it is what
   * the new window is a view of from then on: this window is free to go
   * anywhere afterwards. A pop-out that did not happen leaves the board where it
   * was, with the complaint under it.
   * @private
   */
  async _popOut() {
    const active = this._activeContext();
    // Measured here, while the panel is still open and still where the user is
    // looking at it: this is what the window opens over, and the awaited detach
    // below ends with the panel put away.
    const frame = frameHintOf(this);
    // The new window builds its pins afresh, and finds an unsaved edit only in
    // the server's copy of it — which waits for typing to settle before it is
    // written. Written now, the window opens on the edit, not on the file.
    await flushEditRecovery();
    // The new window starts as a copy of this panel, so detaching changes
    // nothing about what is on screen — it puts what is on screen into a window,
    // which is what the word says. The two go their own ways from there.
    const complaint = await ownerLink.detach(
      pinboardView.getActivePinId() || '',
      active.conversation?.id || '',
      pinboardStore.get(),
      frame,
    );
    pinboardView.setStatus(complaint);
    if (!complaint) pinboardView.close();
  }

  /**
   * Draw the board as it stands.
   */
  render() {
    if (!this._tabbar || !this._content) return;
    // A board window is the window, so it is on screen for as long as it
    // exists. The docked panel is put away with a transform and stays in the
    // document, and the pin mounted in it has no other way to be told.
    this._content.setVisible(isPinboardView() || pinboardView.isOpen());
    if (this._renderBoardState()) return;
    const pins = pinboardStore.get();
    const active = this._activeContext();
    // Kept while there is one to keep: this is the only place the name of the
    // conversation a board is a view of is ever in hand.
    if (isPinboardView()) this._boardTitle = active.conversation?.title || this._boardTitle;
    const json = JSON.stringify(active);
    const contextChanged = json !== this._contextJson;
    this._contextJson = json;

    const activeId = pinboardView.getActivePinId();
    const tabs = pins.map((pin) => {
      const described = describePin(pin, active);
      return {
        id: pin.id,
        title: described.title,
        badge: described.badge,
        unsaved: /** @type {any} */ (this._content).showsUnsaved?.(pin) === true,
        running: taskInventory.heldBy(pin.id).length > 0,
        icon: described.icon,
        colour: described.colour,
        section: described.section,
        // A file's tab is too short to say where it is; its tooltip does.
        path: described.section === 'files' ? described.path || '' : '',
      };
    });
    this._tabbar.setTabs(tabs, activeId);
    this._mobileBar?.setTabs(tabs, activeId, active.project.path);

    const activePin = pins.find((pin) => pin.id === activeId) || null;
    if (isPinboardView()) {
      this._mountTitleBar();
      this._fitTitleBar();
      this._titleWindow(activePin ? describePin(activePin, active).title : '', active.project.path);
    }
    // A retained pin stays mounted while another tab is showing, so the board is
    // the only thing that can say it has gone. The board is shared: it may have
    // been removed by a viewer that is not this one.
    this._content.syncPins(pins);
    const mounted = this._content.setPin(activePin, active);
    // A pin that was already mounted takes the new snapshot in place; one that
    // has just been mounted was given it already.
    if (contextChanged && !mounted) this._content.setActiveContext(active);

    const status = pinboardView.getStatus();
    if (this._status) {
      this._status.textContent = status;
      this._status.hidden = !status;
    }
  }

  /**
   * Show a detached board's two other states in place of the board.
   *
   * A board still opening its conversation is not an empty board — it is a
   * board with nothing yet to be a view of — and one whose conversation went
   * and took every tab with it is a window on its way out. Both say so rather
   * than drawing tabs against a transcript nobody can read.
   *
   * A board that has lost its conversation names it, when it was around long
   * enough to learn the name: this window is one of several, all of them called
   * Pinboard, and which one has stopped working is the question its user is
   * actually asking.
   * @returns {boolean} True when the board itself was not drawn.
   * @private
   */
  _renderBoardState() {
    const placeholder = this._placeholder;
    if (!placeholder) return false;
    const showing = isPinboardView() && this._boardState !== 'ready';

    placeholder.hidden = !showing;
    this._tabbar.hidden = showing;
    // The `+` and the `⋯` beside the tabs go with them: there is nothing yet to
    // add to, and nothing to go back to.
    for (const part of this._titleParts) part.hidden = showing;
    this._content.hidden = showing;
    if (!showing) return false;
    this._fitTitleBar();
    // Nor is the window still named after a pin it has stopped showing.
    this._titleWindow('', this._activeContext().project.path);
    // Nothing may still be reading against a conversation this board cannot
    // show: a pin left mounted here would go on polling for one, and a tab left
    // standing would name it.
    this._contextJson = '';
    this._tabbar.setTabs([], null);
    this._content.setPin(null, this._activeContext());
    // Including the retained ones, which setPin only hides: a pin kept alive
    // here would go on running against a conversation this board can no longer
    // show, which is the very thing this branch exists to prevent. What each
    // hands its next mount is kept, for a board whose conversation comes back.
    this._content.endRetained();

    const gone = this._boardState === 'missing';
    const line = document.createElement('p');
    line.className = 'pinboard-placeholder__line';
    if (!gone) line.textContent = t('Opening the conversation.');
    else if (this._boardTitle) line.textContent = t('“{title}” has gone.', { title: this._boardTitle });
    else line.textContent = t('This conversation is no longer available.');
    placeholder.replaceChildren(line);
    return true;
  }

  /**
   * Tear every mounted pin down and build it again — what an extension reload
   * needs, since the class behind each pin has been replaced.
   * @private
   */
  _remount() {
    this._contextJson = '';
    this._content?.setPin(null, this._activeContext());
    // Retention must not survive a reload: the class behind a retained pin has
    // just been replaced, so keeping the old one alive would be keeping exactly
    // the thing the reload was meant to get rid of. What each pin hands its next
    // mount does survive it — that is the user's, not the class's.
    this._content?.endRetained();
    this.render();
  }

  /**
   * Remove a pin the user closed, asking first when it holds work that would
   * be lost with it (an unsaved edit). Declining keeps the pin as it was.
   * @param {string} pinId - The pin.
   * @returns {Promise<void>}
   * @private
   */
  async _removePin(pinId) {
    const pin = pinboardStore.get().find((p) => p.id === pinId);
    const content = /** @type {any} */ (this._content);
    if (pin) {
      const unsaved = content?.hasUnsavedChanges?.(pin) === true;
      /** @type {{tasks: string[], warning: string}} */
      const stops = (await content?.whatRemovalStops?.(pin)) ?? { tasks: [], warning: '' };
      const name = describePin(pin, this._activeContext()).title;
      if (stops.tasks.length || stops.warning) {
        const remove = await showConfirm(removalQuestion(stops, unsaved), t('Close {name}?', { name }), {
          confirmText: t('Close'), danger: true,
        });
        if (!remove) return;
      } else if (unsaved) {
        const remove = await showConfirm(
          t('{name} has unsaved changes. Remove it anyway?', { name }),
          t('Unsaved changes'),
          { confirmText: t('Remove'), danger: true },
        );
        if (!remove) return;
      }
    }
    await pinboardView.remove(pinId, this._activeContext());
  }

  /**
   * The immutable snapshot every item type is rendered against.
   *
   * One substitution makes a detached board what it is: the conversation is the
   * one its URL names rather than the one this viewer is showing — or none, once
   * that one has gone — and the thread is that conversation's root. A board has no columns and follows no reader,
   * so there is no thread being looked at here to report — and a board that
   * reported this window's own visible conversation would be a second, quieter
   * view of whatever the app is doing, which is the one thing it must not be.
   * @returns {PinActiveContext} Project, conversation and thread as they stand.
   * @private
   */
  _activeContext() {
    // The name as it is drawn — a placeholder in the UI language — or '' for
    // a conversation that has none.
    const titleOf = (/** @type {any} */ conversation) =>
      (conversation.name ? displayConversationName(conversation.name) : '');
    const session = /** @type {any} */ (this._session);
    const path = session?.projectPath || '';
    const project = { path, displayName: basename(path), stateDir: session?.stateDir || '' };
    if (isPinboardView()) {
      const conversation = session?.getConversation?.(boardConversationId()) || null;
      return {
        project,
        conversation: conversation ? { id: conversation.id, title: titleOf(conversation) } : null,
        thread: conversation ? { id: null } : null,
      };
    }
    const conversation = session?.getVisibleConversation?.() || null;
    return {
      project,
      conversation: conversation ? { id: conversation.id, title: titleOf(conversation) } : null,
      thread: conversation ? { id: focusedThreadItemId() } : null,
    };
  }

  /**
   * Open the add picker against whichever control asked for it.
   * @param {HTMLElement|null} [from] - The control that asked, when it is not the
   *   rail's or the title bar's `+` — the phone bar's.
   * @private
   */
  _openPicker(from = null) {
    this._closePicker?.();
    const anchor = /** @type {HTMLElement|null} */ (from || this._rail?.getAddButton() || this._boardAddButton);
    if (!anchor) return;
    this._closePicker = openAddPicker({
      anchor,
      active: this._activeContext(),
      onPick: (typeId) => {
        this._closePicker = null;
        void this._add(typeId);
      },
      onShow: (pinId) => {
        this._closePicker = null;
        pinboardView.setActivePin(pinId);
      },
    });
  }

  /**
   * A pin type's key (pin-commands.js): show the board's pin of that type if it
   * has one — the first, for a type that may have several, since the key is for
   * getting back to it — or else add one as the picker would, and put the keys
   * in it. Declines a type that is not enabled, or that cannot be added here
   * (`canAdd`), leaving the key to whatever else wants it.
   * @param {string} typeId - The item-type id.
   * @returns {boolean} True when the key was the board's.
   */
  openType(typeId) {
    const type = pinboardItemRegistry.getType(typeId);
    if (!type) return false;
    const existing = pinboardStore.get().find((pin) => pin.type === typeId);
    if (existing) {
      pinboardView.reveal(existing.id);
      this.focusInto();
      return true;
    }
    try {
      if (type.canAdd(this._activeContext()) !== true) return false;
    } catch (err) {
      console.error(`[Pinboard] Item type "${typeId}" failed to answer canAdd:`, err);
      return false;
    }
    void this._add(typeId).then((pin) => {
      if (pin) this.focusInto();
    });
    return true;
  }

  /**
   * Add a pin of a type, giving the item type its chance to ask for a config
   * first. A picker the user backed out of is not an error.
   * @param {string} typeId - The chosen item-type id.
   * @returns {Promise<import('../services/pinboard-store.js').Pin|null>} The pin
   *   added or shown, or null.
   * @private
   */
  async _add(typeId) {
    const type = pinboardItemRegistry.getType(typeId);
    if (!type) return null;
    /** @type {Record<string, any>|null} */
    let config = {};
    const abort = new AbortController();
    try {
      config = await type.configure({ active: this._activeContext(), signal: abort.signal });
    } catch (err) {
      pinboardView.setStatus(t("Couldn't add that pin. {error}", { error: extractErrorMessage(err) }));
      return null;
    }
    if (config === null) return null;
    return pinboardView.add(typeId, config);
  }
}

customElements.define('pinboard-panel', PinboardPanel);
