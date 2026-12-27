//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-shell> — the pinboard's attached surface: the scrim, and the panel
 * that slides over the working area. The control that opens it is the header
 * bar's own button, which this element adopts rather than builds — the board is
 * one of the window's surfaces, so its toggle stands with the window's controls
 * at every width.
 *
 * By default the board OVERLAYS the workspace rather than taking width from it.
 * The conversation columns are wide, horizontally scrolling and full of held
 * scroll positions; narrowing them every time the board opens would reflow and
 * jump the thing the user was reading, to show them something beside it.
 *
 * DOCKED, it takes the width instead: a column at the end of the row, beside the
 * conversation, for a window wide enough to keep it there. That is the user's
 * choice ({@link DOCKED_PREF}, the rail's dock toggle), so the reflow happens
 * once, when they make it, not on every opening. A docked board is part of the
 * workspace rather than in front of it, and everything that follows from being
 * in front stands down: no scrim, no slide, no swipe away, no popup token (so
 * Escape leaves it alone and every shortcut keeps working), and ⌘F and Ctrl+Tab
 * are the conversation's unless focus is in the board. It also comes back open
 * at launch if it was open when the window was left ({@link OPEN_PREF}). A
 * window too narrow for it floats the board as before, the choice kept for when
 * the window is wide again.
 *
 * Opening is latched — a click, or the shortcut. Clicking inside the board never
 * closes it, and neither does the pointer leaving: file previews, text selection
 * and drags all need to survive a wandering mouse. There is no hover peek. A
 * finger has one more way out: the board can be swiped back off the edge it
 * arrived from, as the conversation drawer and a bottom sheet can.
 *
 * The board's own chords — the toggle and ⌥⌘←/→ — are window-scope commands
 * (key-shortcut-manager.js), so they fire over the floating board's panel token
 * as ⌘K and the session numbers do, and only a modal stands them down. ⌘F is
 * the conversation's command, which the board claims while it is in front.
 * @module components/pinboard-shell
 */

import JugglerElement from './juggler-element.js';
import pinboardStore from '../services/pinboard-store.js';
import pinboardView from '../services/pinboard-view.js';
import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import wsService from '../services/websocket.js';
import { REGISTRIES_RELOADED } from '../registries/reload-registries.js';
import keyShortcutManager, { pinCommandId } from '../services/key-shortcut-manager.js';
import { PIN_COMMAND_GROUP, pinCommandDefs, pinCommandTypes } from '../services/pin-commands.js';
import { whenRegistriesReady } from '../registries/registry-ready.js';
import { markPopupOpen } from '../utils/popup-manager.js';
import { attachSwipeDismiss } from '../utils/swipe-dismiss.js';
import { holdLifted } from '../utils/reorder-drag.js';
import { errorText } from '../../sdk/lib/error-utils.js';
import { basename } from '../../sdk/lib/path-containment.js';
import { isPinboardView } from '../utils/view-mode.js';
import { ZOOM_APPLIED } from '../utils/zoom-manager.js';
import { t } from '../../sdk/lib/i18n.js';
import findBar from './find-bar.js';
import { cachedWindowPref, getWindowPref, setWindowPref } from '../services/prefs.js';
import RecentTabSwitcher, { recentTabOrder } from './recent-tab-switcher.js';
import './pinboard-panel.js';

/** The window preference holding the panel's width, in rem. */
const WIDTH_PREF = 'juggler-pinboard-width';

/**
 * The popup id the floating board's token is held under, so its own Ctrl+Tab
 * switcher can tell the board from an overlay on top of it, and the surface its
 * ⌘F claim is made for.
 */
const PINBOARD_POPUP_ID = 'pinboard';

/**
 * Panel width bounds. Wide, on purpose: what the board is for changes with what
 * is on it — a task list wants a strip, a file wants most of the window — so
 * the bounds are the extremes of usefulness rather than a house opinion. The
 * floor is in rem; the ceiling is a fraction of the window, so a wide display
 * gets a wide board and a sliver of the workspace always stays in view to
 * click back to.
 */
const MIN_WIDTH_REM = 20;
const MAX_WIDTH_FRACTION = 0.85;
const DEFAULT_WIDTH_REM = 34;

/** The window preference saying the board is docked beside the conversation. */
const DOCKED_PREF = 'juggler-pinboard-docked';

/**
 * The window preference saying the board was last left open, so a docked board
 * comes back as it was left. A floating board always starts closed: it would
 * cover the conversation the window was opened to show.
 */
const OPEN_PREF = 'juggler-pinboard-open';

/**
 * What a docked board leaves the rest of the row: the conversation bar and a
 * conversation column worth reading. A window that cannot give the board its
 * floor as well floats it, and a docked board is never dragged wider than this
 * leaves room for.
 */
const DOCKED_WORKSPACE_REM = 40;

/** The longest selection that becomes a project search's query. */
const MAX_SELECTED_QUERY = 200;

/**
 * The text selected where the user is, as a project search's query: in the
 * text field that holds focus, or in the page. Only a short run of text on one
 * line counts — a selected paragraph is something being read, not searched
 * for. '' for none.
 * @returns {string} The query.
 */
function selectionForSearch() {
  const field = /** @type {HTMLInputElement|HTMLTextAreaElement|null} */ (document.activeElement);
  let text = '';
  if (field?.tagName === 'INPUT' || field?.tagName === 'TEXTAREA') {
    const { selectionStart, selectionEnd, value } = field;
    if (selectionStart !== null && selectionEnd !== null) text = value.slice(selectionStart, selectionEnd);
  } else {
    text = window.getSelection()?.toString() || '';
  }
  text = text.trim();
  return text && !text.includes('\n') && text.length <= MAX_SELECTED_QUERY ? text : '';
}

class PinboardShell extends JugglerElement {
  constructor() {
    super();
    /** @type {HTMLElement|null} @private The header bar's toggle, adopted on build. */
    this._toggleButton = null;
    /** @type {HTMLElement|null} @private */
    this._scrim = null;
    /** @type {any} @private */
    this._panel = null;
    /** @type {(() => void)|null} @private Popup-manager token held while open. */
    this._releasePopup = null;
    /** @type {HTMLElement|null} @private Where focus was when the board opened. */
    this._focusReturn = null;
    /** @type {import('../model/session.js').default|null} @private */
    this._session = null;
    /** @type {boolean} @private Whether the board has been fetched for this project. */
    this._loadStarted = false;
    /** @type {Promise<any>|null} @private The board's arrival, for work that must follow it. */
    this._loaded = null;
    /** @type {boolean} @private Whether this viewer has asked to furnish a new board. */
    this._furnishStarted = false;
    /** @type {boolean} @private Whether this viewer has pruned the board's retired pins. */
    this._pruneStarted = false;
    /** @type {number} @private The panel's width in rem, after clamping. */
    this._widthRem = DEFAULT_WIDTH_REM;
    /** @type {number} @private The width asked for, before this window's room clamps it. */
    this._preferredRem = DEFAULT_WIDTH_REM;
    /** @type {boolean} @private The user's choice to dock the board. */
    this._docked = false;
    /** @type {boolean} @private Whether the user has used the dock toggle in this window. */
    this._dockChosen = false;
    /** @type {boolean} @private Whether the next opening came from the toggle, and takes focus. */
    this._openedByToggle = false;
    /** @type {boolean|null} @private Whether the board was left open, once the session has said. */
    this._leftOpen = null;
    /** @type {boolean} @private Whether a docked board has had its chance to come back open. */
    this._reopenSpent = false;
    /** @type {RecentTabSwitcher|null} @private A board window's Ctrl+Tab switcher. */
    this._recentTabs = null;
    /** @type {Array<() => void>} @private Unregisters the pin types' key handlers. */
    this._pinCommandsOff = [];
  }

  connectedCallback() {
    this._build();
    this.addCleanup(pinboardStore.subscribe(() => this._syncVisibility()));
    this.addCleanup(pinboardView.subscribe(() => this._syncOpen()));
    const onReveal = (/** @type {any} */ data) => this._onPinboardReveal(data);
    wsService.on('pinboard-reveal', onReveal);
    this.addCleanup(() => wsService.off('pinboard-reveal', onReveal));
    // Enabling or disabling an extension can be what gives the board its first
    // item type, or takes its last one away — and each type its key.
    this.onDocument(REGISTRIES_RELOADED, () => {
      this._syncVisibility();
      this._syncPinCommands();
    });
    this._syncPinCommands();
    void whenRegistriesReady().then(() => { if (this.isConnected) this._syncPinCommands(); });
    this.addCleanup(() => {
      for (const off of this._pinCommandsOff.splice(0)) off();
      keyShortcutManager.setDynamicCommands(PIN_COMMAND_GROUP, []);
    });
    this.addCleanup(keyShortcutManager.register('toggle-pinboard', () => this._toggleFromKey()));
    this.addCleanup(keyShortcutManager.register('prev-pin', () => this._cyclePins(-1)));
    this.addCleanup(keyShortcutManager.register('next-pin', () => this._cyclePins(1)));
    this.addCleanup(keyShortcutManager.claim('find-in-conversation', PINBOARD_POPUP_ID, () => this._openFind()));
    this.addCleanup(keyShortcutManager.register('search-project', () => this._openSearch()));
    // The board's width is in rem and its room is the window's, so it is laid
    // out again whenever either changes size.
    this.onWindow('resize', () => this._syncDock());
    this.onDocument(ZOOM_APPLIED, () => this._syncDock());
    this._setupRecentTabs();
    this._syncDock();
    this._syncVisibility();
    this._syncOpen();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._releasePopup?.();
    this._releasePopup = null;
    this._recentTabs?.destroy();
    this._recentTabs = null;
  }

  /**
   * Ctrl+Tab while the board is open: its pins in order of use, the way the
   * key walks the conversations otherwise. The desktop window claims the press
   * and re-raises it as `juggler:recent-tab` (see recent-tab-switcher.js). In
   * the Juggler shell the conversation bar hears it too, and stands down while
   * the board's popup token is held; a closed board leaves the key to the bar.
   * @private
   */
  _setupRecentTabs() {
    this._recentTabs?.destroy();
    this._recentTabs = new RecentTabSwitcher({
      label: t('Recent pins'),
      ownPopupIds: [PINBOARD_POPUP_ID],
      order: () => recentTabOrder(pinboardView.recentlyUsedPinIds(), pinboardView.getActivePinId(),
        pinboardStore.get().map((pin) => pin.id)),
      visibleId: () => pinboardView.getActivePinId(),
      describe: (id) => this._panel?.recentTabRow(id) ?? { name: id, place: '' },
      show: (id) => {
        pinboardView.setActivePin(id);
        this._panel?.focusInto();
      },
    });
    this._recentTabs.init();
    this.onWindow('juggler:recent-tab', (e) => {
      // A docked board holds no popup token, so the conversation bar is not
      // standing down for it: the key is the bar's, as it is with the board shut.
      if (this.hidden || !pinboardView.isOpen() || this.isDocked()) return;
      this._recentTabs?.press(/** @type {CustomEvent} */ (e).detail?.direction === 'prev' ? -1 : 1);
    });
  }

  /**
   * Supply the session, and fetch the board once there is a project to have one.
   * @param {import('../model/session.js').default} session - The viewer's session.
   * @returns {void}
   */
  setSession(session) {
    this._session = session;
    this._panel?.setSession(session);
    this._syncVisibility();
    if (!session) return;
    this.addCleanup(session.subscribe((event) => {
      if (event.type === 'session:loaded') this._syncVisibility();
    }));
  }

  /**
   * Follow an advisory request to show a pin when it came from the conversation
   * this viewer is watching and doing so would not cover a draft in progress.
   * Detached boards ignore it: the agent targets the shared docked board, while
   * a detached window is an arrangement the user made for its own purpose.
   * @param {{board?: string, pin?: string, from?: string}} data - Reveal request.
   * @private
   */
  _onPinboardReveal(data) {
    if (isPinboardView() || data?.board !== 'main' || !data?.pin) return;
    const from = data.from || '';
    if (!from || !this._session?.shouldFollowRequest?.(from)) return;
    if (!pinboardStore.getPin(data.pin)) return;
    pinboardView.reveal(data.pin);
  }

  /**
   * Build the surface once: scrim, panel and its resize handle, and adopt the
   * header bar's toggle.
   * @private
   */
  _build() {
    if (this._panel) return;
    if (isPinboardView()) {
      this._buildDetached();
      return;
    }

    const scrim = document.createElement('div');
    scrim.className = 'pinboard-scrim';
    // Dimming is decoration; the click it catches is the outside-click dismissal.
    scrim.setAttribute('aria-hidden', 'true');
    this.on(scrim, 'click', () => pinboardView.close());

    const panel = document.createElement('pinboard-panel');
    panel.id = 'pinboard-panel';
    panel.className = 'pinboard-panel';
    panel.setAttribute('role', 'complementary');
    panel.setAttribute('aria-label', t('Pinboard'));

    const handle = document.createElement('div');
    handle.className = 'pinboard-resize-handle';
    handle.setAttribute('aria-hidden', 'true');
    this.on(handle, 'pointerdown', (e) => this._beginResize(/** @type {PointerEvent} */ (e)));
    panel.appendChild(handle);

    this.append(scrim, panel);
    this._scrim = scrim;
    this._panel = panel;

    // Push it back off the right edge it came in from — the mirror of the
    // sidebar drawer's leftward swipe, and the same gesture. The panel's own
    // drags are conceded: the resize grip on its left edge by name, and a tab a
    // finger has lifted to reorder by asking whether one has — a press on a tab
    // that has not lifted yet is still a swipe. The rest is conceded by scroll
    // position, because the
    // board's content is a scroll box and its commonest occupant is a code block
    // wider than a phone — a rightward drag there is the reader coming back to
    // the left margin until there is no margin left to come back to.
    this.addCleanup(attachSwipeDismiss(panel, {
      direction: 'right',
      thresholdPx: 60,
      isActive: () => pinboardView.isOpen() && !this.isDocked() && !holdLifted(),
      exclude: '.pinboard-resize-handle, .pinboard-rail__resize',
      yieldToScroll: true,
      onDismiss: () => pinboardView.close(),
    }));

    this._applyWidth(loadWidth());
    // And again with the width this window actually has stored, once the
    // session answers. A viewer that has never set one keeps the default rather
    // than being handed another window's.
    void getWindowPref(WIDTH_PREF, null).then((stored) => {
      const rem = parseFloat(stored);
      if (Number.isFinite(rem) && rem > 0 && rem !== this._preferredRem) this._applyWidth(rem);
    });

    // Docked or not, on the same terms as the width: the cache at once, so the
    // board never lays out the wrong way first, then the session's copy. Whether
    // it was left open waits for the session alone — opening on a stale cache
    // and shutting again a moment later would be worse than waiting.
    this._docked = cachedWindowPref(DOCKED_PREF, null) === true;
    void Promise.all([getWindowPref(DOCKED_PREF, null), getWindowPref(OPEN_PREF, null)]).then(([docked, open]) => {
      if (!this.isConnected) return;
      // A click on the toggle before the session answered is newer than its answer.
      if (!this._dockChosen) this._setDocked(docked === true, false);
      this._leftOpen = open === true;
      this._reopen();
    });
    this.on(panel, 'pinboard-dock', (e) => {
      this._setDocked(!!(/** @type {CustomEvent} */ (e).detail?.docked), true);
    });

    // The toggle belongs to the header bar, beside the window's other controls,
    // and is written in the markup there — the shell only wires it up and keeps
    // its expanded state honest.
    const toggle = document.getElementById('pinboard-header-button');
    if (toggle) {
      this._toggleButton = toggle;
      toggle.title = t('Toggle Pinboard');
      toggle.setAttribute('aria-label', t('Toggle Pinboard'));
      this.on(toggle, 'click', () => this._toggle());
    }
  }

  /**
   * Build the board as the whole window rather than as an overlay in one: the
   * panel and nothing else. There is no toggle to adopt because there is nothing
   * to open, no scrim because there is no workspace behind to dim, and no resize
   * handle because the window itself is the width control.
   * @private
   */
  _buildDetached() {
    const panel = document.createElement('pinboard-panel');
    panel.id = 'pinboard-panel';
    panel.className = 'pinboard-panel';
    panel.setAttribute('role', 'main');
    panel.setAttribute('aria-label', t('Pinboard'));
    this.append(panel);
    this._panel = panel;
  }

  /**
   * Open or close the board, remembering where focus was so closing can put it
   * back.
   * @private
   */
  _toggle() {
    if (pinboardView.isOpen()) {
      pinboardView.close();
      return;
    }
    const focused = document.activeElement;
    this._focusReturn = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    this._openedByToggle = true;
    pinboardView.open();
  }

  /**
   * Reflect the view state: the class the CSS animates from, the popup token
   * Escape and Back dismiss through, and where focus goes.
   * @private
   */
  _syncOpen() {
    const open = pinboardView.isOpen();
    if (open === this.classList.contains('is-open')) return;
    const byToggle = this._openedByToggle;
    this._openedByToggle = false;
    this.classList.toggle('is-open', open);
    this._toggleButton?.setAttribute('aria-expanded', String(open));

    // A detached board is the window's only content, so it holds no popup token
    // — Escape dismisses the topmost surface, and here that would be everything
    // the window has — and there is nowhere to return focus to on close.
    if (isPinboardView()) return;

    // Kept for a docked board's next launch. Not when the board is put away
    // because it has nothing to show: that is no choice of the user's.
    if (!this.hidden) void setWindowPref(OPEN_PREF, open);
    this._syncPopup();

    if (open) {
      // A docked board opened by anything but its own toggle — the agent
      // revealing a pin, the window coming back at launch — opens beside the
      // conversation, where taking focus would take it from the message box.
      if (!this.isDocked() || byToggle) this._panel?.focusInto();
      return;
    }

    // Before focus is handed back, so the bar's own restore doesn't take it
    // again on the way out.
    findBar.closeFor(this);
    const back = this._focusReturn?.isConnected ? this._focusReturn : this._toggleButton;
    this._focusReturn = null;
    // A docked board was not in front of anything, so focus elsewhere stays
    // where it is; only focus the board is taking away with it needs a home.
    const focused = document.activeElement;
    if (this.isDocked() && !(focused && this.contains(focused))) return;
    // Scrolling is the workspace's business, not focus's: the element focus goes
    // back to may have been scrolled away while the board was up, and hauling
    // the columns to it would move what the reader was reading.
    back?.focus({ preventScroll: true });
  }

  /**
   * Hold the popup token while the board is in front of the workspace, and only
   * then. Escape and the browser/mobile Back button dismiss via popup-manager.
   * The token is held with markPopupOpen rather than registerOpenPopup, so the
   * board is not closed by the add picker (or any other menu) opening over it;
   * its id lets the board's own Ctrl+Tab tell it from those, and its ⌘F claim
   * know it is in front. It is a panel: window-scope keys (⌘K, the session
   * numbers, the board's own) go on past it, and workspace keys stand down for
   * the conversation it covers. A docked board holds none: it covers nothing, and
   * a token would stand the conversation's keys down beside it.
   * @private
   */
  _syncPopup() {
    const wanted = pinboardView.isOpen() && !isPinboardView() && !this.isDocked();
    if (wanted && !this._releasePopup) {
      this._releasePopup = markPopupOpen(() => pinboardView.close(), { id: PINBOARD_POPUP_ID, kind: 'panel' });
    } else if (!wanted && this._releasePopup) {
      this._releasePopup();
      this._releasePopup = null;
    }
  }

  /**
   * @returns {boolean} Whether the board is laid out beside the conversation:
   *   docked by the user, in a window with room for it.
   */
  isDocked() {
    return this.classList.contains('is-docked');
  }

  /**
   * Dock the board beside the conversation, or float it over again.
   * @param {boolean} docked - Whether to dock it.
   * @param {boolean} save - Whether this is the user's choice, to be kept.
   * @private
   */
  _setDocked(docked, save) {
    if (save) {
      this._dockChosen = true;
      void setWindowPref(DOCKED_PREF, docked);
    }
    if (this._docked === docked) return;
    this._docked = docked;
    this._syncDock();
  }

  /**
   * Lay the board out as the choice and the window's room allow, and everything
   * that follows from where it lies: the toggle's state, the width it may have,
   * and the popup token.
   * @private
   */
  _syncDock() {
    if (!this._panel || isPinboardView()) return;
    const room = this._hasDockRoom();
    this.classList.toggle('is-docked', this._docked && room);
    this._panel.setDocking?.({ offered: room, docked: this._docked });
    this._layoutWidth();
    this._syncPopup();
  }

  /**
   * @returns {boolean} Whether the row the board is in can give it its floor
   *   and still leave {@link DOCKED_WORKSPACE_REM} for the rest.
   * @private
   */
  _hasDockRoom() {
    const row = this.parentElement;
    if (!row) return false;
    return row.clientWidth / remPx() >= MIN_WIDTH_REM + DOCKED_WORKSPACE_REM;
  }

  /**
   * Bring a docked board back open if it was left open, once: when the session
   * has said how it was left, and the board has something to show.
   * @private
   */
  _reopen() {
    if (this._reopenSpent || this._leftOpen === null || this.hidden) return;
    this._reopenSpent = true;
    if (this._leftOpen && this.isDocked() && !pinboardView.isOpen()) pinboardView.open();
  }

  /**
   * Show the board only when it is worth having: a project to own it, and either
   * an item type that can fill a tab or a pin already on the board. A toggle that
   * opens an empty board with nothing to put in it is worse than no toggle — so
   * with no pinboard extension enabled, the surface stays away rather than
   * advertising itself.
   *
   * A pin whose extension has been disabled still counts: it is the only way
   * back to a board holding pins nothing can currently render.
   * @private
   */
  _syncVisibility() {
    const hasProject = !!this._session?.projectPath;
    if (hasProject && !this._loadStarted) {
      this._loadStarted = true;
      this._loaded = pinboardStore.load().catch((err) => {
        pinboardView.setStatus(t('Couldn\'t load the pinboard. {error}', { error: errorText(err) }));
      });
    }
    const enabled = pinboardItemRegistry.getEnabledTypes();
    // A new board is furnished with its starting tabs once, and this waits for
    // two things before asking whose turn it is. The board, because a load still
    // in flight would land on top of the tabs just written. And an item type to
    // furnish it with, because the registry fills after the extensions arrive —
    // a board claimed while it was empty would be laid out with nothing and
    // never asked about again.
    if (this._loaded && !this._furnishStarted && enabled.length > 0) {
      this._furnishStarted = true;
      const path = this._session?.projectPath || '';
      const project = { path, displayName: basename(path), stateDir: this._session?.stateDir || '' };
      void this._loaded.then(() => pinboardView.furnish({ project, conversation: null, thread: null }));
    }
    // A withdrawn pin type is taken off the board once its board has arrived.
    // Unlike furnishing, this waits for nothing else and is not claimed: the
    // registry can never learn the type, every board carries its own copy of
    // the tab, and a remove of a pin already gone changes nothing.
    if (this._loaded && !this._pruneStarted) {
      this._pruneStarted = true;
      void this._loaded.then(() => pinboardView.prune());
    }
    const usable = enabled.length > 0 || pinboardStore.get().length > 0;
    this.hidden = !hasProject || !usable;
    // The toggle lives in the header rather than in here, so it does not go away
    // with the shell and has to be told.
    if (this._toggleButton) this._toggleButton.hidden = this.hidden;
    if (this.hidden) {
      pinboardView.close();
      return;
    }
    // Open is the detached board's only state, and this is the moment it can
    // first be in it: the shell is built before the session arrives, so at build
    // time there is no project yet and nothing to show.
    if (isPinboardView()) {
      pinboardView.open();
      return;
    }
    this._reopen();
  }

  /**
   * The toggle chord (⌘P). Window scope, so it closes the floating board over
   * the board's own token, and a modal stands it down either way.
   * @returns {boolean} True when the keystroke was the board's.
   * @private
   */
  _toggleFromKey() {
    // Nothing to toggle when the board is the window: closing it would mean
    // closing the window, which is what the window's own controls are for.
    if (this.hidden || isPinboardView()) return false;
    this._toggle();
    return true;
  }

  /**
   * Step along the tabs from wherever focus is.
   *
   * The panel's own plain arrows are the ones reached for, and they defer to
   * whatever is inside the pin. These do not: focus in a text field, in a pin
   * that has claimed the arrows for itself, anywhere in the window at all, and
   * the board still moves. That is the whole job — one gesture that is never
   * anyone else's.
   *
   * Only while the board is open; a closed board leaves the key alone.
   * @param {number} delta - -1 for the previous pin, 1 for the next.
   * @returns {boolean} True when the keystroke was the board's.
   * @private
   */
  _cyclePins(delta) {
    if (this.hidden || !pinboardView.isOpen()) return false;
    pinboardView.selectRelative(delta);
    return true;
  }

  /**
   * Give every pin type the board can add a command of its own
   * (services/pin-commands.js), replacing the last set: run whenever the item
   * types may have changed. In a board's own window the keys add to that board.
   * @private
   */
  _syncPinCommands() {
    for (const off of this._pinCommandsOff.splice(0)) off();
    const defs = pinCommandDefs();
    keyShortcutManager.setDynamicCommands(PIN_COMMAND_GROUP, defs);
    for (const type of pinCommandTypes()) {
      this._pinCommandsOff.push(keyShortcutManager.register(pinCommandId(type.id), () => this._openPinType(type.id)));
    }
  }

  /**
   * A pin type's key: its pin, shown or added (PinboardPanel#openType). Passes
   * the key on while the board is not drawn here.
   * @param {string} typeId - The item-type id.
   * @returns {boolean} True when the keystroke was the board's.
   * @private
   */
  _openPinType(typeId) {
    if (this.hidden || !this._panel) return false;
    return this._panel.openType(typeId);
  }

  /**
   * Begin a project search (⇧⌘F): open the Search pin, or reveal the one there
   * is, aimed at the tree the visible conversation works in, with that
   * conversation for the scopes that name one and any selected text as the
   * query — then put the keys in its query box. Which tree a search is of is
   * decided here, when it is begun, and nowhere else: the pin does not follow
   * the conversations the user moves between afterwards.
   *
   * Passes the key on when the board is not drawn here, or the Search pin's
   * extension is off.
   * @returns {boolean} True when the keystroke was the board's.
   * @private
   */
  _openSearch() {
    if (this.hidden || !pinboardItemRegistry.getType('search')) return false;
    const conversation = this._session?.getVisibleConversation?.();
    /** @type {Record<string, unknown>} */
    const request = { root: conversation?.workspaceId || '' };
    if (conversation?.id) {
      request.conv = conversation.id;
      request.convTitle = conversation.name || '';
    }
    const selected = selectionForSearch();
    if (selected) request.query = selected;
    void pinboardView.add('search', request).then((pin) => {
      if (pin) this._panel?.focusInto();
    });
    return true;
  }

  /**
   * Open the find bar on the pin being read: the board's claim on ⌘F, asked
   * while the board is in front, ahead of the conversation's own handler. It is
   * the same command aimed at whatever is in front — and passes the key on when
   * the board has no pin to search, leaving the browser's own find to it.
   * @returns {boolean} True when the keystroke was the board's.
   * @private
   */
  _openFind() {
    if (this.hidden || !pinboardView.isOpen()) return false;
    // Beside the conversation, the board is not what is in front: ⌘F is the
    // conversation's unless the reader is in the board.
    const focused = document.activeElement;
    if (this.isDocked() && !(focused && this.contains(focused))) return false;
    const content = /** @type {any} */ (this.querySelector('pinboard-content'));
    if (!content?.getFindTarget?.()) return false;
    findBar.open(content);
    return true;
  }

  /**
   * Drag the panel's left edge. Dragging left widens it, so the delta is the
   * opposite way round from a column handle.
   * @param {PointerEvent} start - The pointerdown on the handle.
   * @private
   */
  _beginResize(start) {
    if (start.button !== 0) return;
    start.preventDefault();
    const handle = /** @type {HTMLElement} */ (start.currentTarget);
    handle.setPointerCapture(start.pointerId);
    handle.classList.add('dragging');
    const startX = start.clientX;
    const startWidth = /** @type {HTMLElement} */ (this._panel).getBoundingClientRect().width;

    const onMove = (/** @type {PointerEvent} */ move) => {
      this._applyWidth((startWidth + (startX - move.clientX)) / remPx());
    };
    const onUp = () => {
      handle.classList.remove('dragging');
      handle.removeEventListener('pointermove', /** @type {any} */ (onMove));
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      // What the drag ended on is the width chosen, not however far past the
      // limit the pointer went.
      this._preferredRem = this._widthRem;
      saveWidth(this._widthRem);
    };
    handle.addEventListener('pointermove', /** @type {any} */ (onMove));
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  /**
   * Ask for a panel width, which is laid out clamped to its bounds.
   * @param {number} rem - The requested width in rem.
   * @private
   */
  _applyWidth(rem) {
    this._preferredRem = rem;
    this._layoutWidth();
  }

  /**
   * Lay the width asked for out within this window's bounds. Floating, the
   * ceiling is a share of the window; docked, it is whatever leaves the rest of
   * the row its {@link DOCKED_WORKSPACE_REM}. On a window too narrow for the
   * floor the floor wins, and the stylesheet's `max-width: 100%` keeps the
   * panel inside the working area. The width asked for is kept as it was, so a
   * window made narrow and then wide again gives the board its width back.
   * @private
   */
  _layoutWidth() {
    const viewportRem = window.innerWidth / remPx();
    const ceiling = this.isDocked()
      ? (/** @type {HTMLElement} */ (this.parentElement).clientWidth / remPx()) - DOCKED_WORKSPACE_REM
      : viewportRem * MAX_WIDTH_FRACTION;
    const max = Math.max(MIN_WIDTH_REM, ceiling);
    this._widthRem = Math.max(MIN_WIDTH_REM, Math.min(max, this._preferredRem));
    this.style.setProperty('--pinboard-width', `${this._widthRem}rem`);
  }
}

/**
 * @returns {number} The root font size in CSS pixels.
 */
function remPx() {
  return parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
}

/**
 * The width this window last chose, as far as is known without waiting.
 *
 * The width belongs to the window it is on: a desktop window keeps it in the
 * project's session, and a remote viewer — a phone, a second laptop — keeps its
 * own on its own device, since the server refuses that write. That is what
 * stops a laptop and a large display arguing about how wide the board is, and
 * the session is what makes the answer survive a relaunch.
 * @returns {number} A width in rem.
 */
function loadWidth() {
  const saved = parseFloat(cachedWindowPref(WIDTH_PREF, null));
  return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_WIDTH_REM;
}

/**
 * Remember a width for next time.
 * @param {number} rem - The width to store.
 * @returns {void}
 */
function saveWidth(rem) {
  void setWindowPref(WIDTH_PREF, rem);
}

customElements.define('pinboard-shell', PinboardShell);
