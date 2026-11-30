//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-rail> — the docked board's left edge: the controls that put the
 * board away, the list of pins (components/pinboard-tabbar.js) with the `+`
 * straight after the last of them, where the next pin would go, and at its
 * foot the two toggles that say how the board is laid out: whether it lies over
 * the conversation or beside it, and whether the rail keeps its names showing.
 * They are rail actions, drawn as Hide and Pop out are — the glyph at the left
 * of a row, its name beside it once the rail opens — so the glyph stays under a
 * pointer that opened the rail by resting on it. Both show and name what a click
 * would do, and keep their state in `aria-pressed`.
 *
 * Collapsed, it is a column of glyphs a little wider than one, and each names
 * itself under the pointer. It opens to show every name and a close button on
 * each pin in three ways:
 * - the pointer resting on it ({@link OPEN_DELAY_MS}) — it opens over the pin,
 *   with a shadow, and closes again when the pointer leaves;
 * - keyboard focus arriving in it, for the same reason and on the same terms;
 * - the chevron at its foot, which keeps it open and pushes the pin over instead.
 *   That one is a choice, so it is kept ({@link PINNED_PREF}), as the board's
 *   width is. On a touch screen, which has no hover, it is the way to open it.
 *
 * Like the list it holds, it renders and reports: Hide, Pop out, `+` and the
 * dock toggle are events for the panel or the shell to act on. Keeping the
 * names showing is the rail's own business, so that one it keeps itself; where
 * the board lies is the shell's (components/pinboard-shell.js), which tells it
 * through {@link PinboardRail#setDocking}.
 * @module components/pinboard-rail
 */

import JugglerElement from './juggler-element.js';
import { cachedWindowPref, getWindowPref, setWindowPref } from '../services/prefs.js';
import { escapeHtml } from '../../sdk/lib/html.js';
import { t } from '../../sdk/lib/i18n.js';
import './pinboard-tabbar.js';

/**
 * How long the pointer rests on the collapsed rail before it opens. Long enough
 * that crossing it on the way to the pin opens nothing; short enough that
 * stopping on it to read is answered at once.
 */
const OPEN_DELAY_MS = 300;

/** Whether the rail is kept open, as a preference of this window. */
const PINNED_PREF = 'juggler-pinboard-rail-pinned';

/**
 * A button of the rail's: its glyph, and the name it shows while the rail is open.
 * @param {string} className - Its own class.
 * @param {string} iconHtml - Its glyph.
 * @param {string} label - What it says and is called.
 * @returns {HTMLButtonElement} The button.
 */
function railButton(className, iconHtml, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `pinboard-rail__action ${className}`;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = `${iconHtml}<span class="pinboard-rail__label">${escapeHtml(label)}</span>`;
  return button;
}

/**
 * Draw one of the foot's toggles as {@link railButton} draws an action: the
 * glyph of what a click would do, the name of that beside it, and the state it
 * is in. The name has to fit the open rail, so it is short; the tooltip says it
 * in full, as Pop out's does.
 * @param {HTMLButtonElement} button - The toggle.
 * @param {boolean} pressed - Whether its setting is on.
 * @param {{icon: string, label: string, tooltip: string}} next - What a click would do.
 * @returns {void}
 */
function setToggle(button, pressed, next) {
  button.title = next.tooltip;
  button.setAttribute('aria-label', next.label);
  button.setAttribute('aria-pressed', String(pressed));
  const glyph = document.createElement('span');
  glyph.className = next.icon;
  glyph.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'pinboard-rail__label';
  name.textContent = next.label;
  button.replaceChildren(glyph, name);
}

class PinboardRail extends JugglerElement {
  constructor() {
    super();
    /** @type {any} @private The list of pins. */
    this._tabbar = null;
    /** @type {HTMLButtonElement|null} @private */
    this._addButton = null;
    /** @type {HTMLButtonElement|null} @private The chevron that keeps the names showing. */
    this._keepButton = null;
    /** @type {HTMLButtonElement|null} @private The toggle that docks the board beside the conversation. */
    this._dockButton = null;
    /** @type {HTMLButtonElement|null} @private */
    this._popOutButton = null;
    /** @type {{offered: boolean, docked: boolean}} @private What the shell last said about docking. */
    this._docking = { offered: false, docked: false };
    /** @type {boolean} @private Kept open by the chevron. */
    this._pinned = false;
    /** @type {boolean} @private Opened for now, by the pointer or the keyboard. */
    this._peeking = false;
    /** @type {ReturnType<typeof setTimeout>|null} @private */
    this._openTimer = null;
  }

  connectedCallback() {
    this._build();
    this._setPinned(cachedWindowPref(PINNED_PREF, null) === true, false);
    // The cache answers at once, so the rail never draws at the wrong width
    // first; the session's copy, which may be another window's newer choice, is
    // what it then settles on.
    void getWindowPref(PINNED_PREF, null).then((stored) => {
      if (this.isConnected) this._setPinned(stored === true, false);
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._cancelOpen();
  }

  /** @returns {any} The list of pins this rail holds. */
  get tabbar() {
    return this._tabbar;
  }

  /**
   * The `+`, so the panel can anchor the add picker to it and put focus back on
   * it when the picker closes.
   * @returns {HTMLButtonElement|null} The add button.
   */
  getAddButton() {
    return this._addButton;
  }

  /**
   * Offer Pop out, or not: only a viewer a board could find its way back to can
   * give one a window.
   * @param {boolean} offered - Whether to show it.
   * @returns {void}
   */
  setPopOutOffered(offered) {
    if (this._popOutButton) this._popOutButton.hidden = !offered;
  }

  /**
   * Show the dock toggle in the state the shell has the board in. It is offered
   * only where docking can happen — a window with room for the board beside a
   * conversation — since a toggle that changes nothing on screen is a broken one.
   * @param {{offered: boolean, docked: boolean}} docking - Whether to show the
   *   toggle, and whether the board is docked.
   * @returns {void}
   */
  setDocking(docking) {
    this._docking = { offered: !!docking.offered, docked: !!docking.docked };
    this._syncDock();
  }

  /** @returns {boolean} Whether the rail is kept open. */
  get pinned() {
    return this._pinned;
  }

  /**
   * @private
   */
  _build() {
    if (this._tabbar) return;
    const inner = document.createElement('div');
    inner.className = 'pinboard-rail__inner';

    const top = document.createElement('div');
    top.className = 'pinboard-rail__top';
    const hide = railButton('pinboard-rail__hide', '<span class="icon-close" aria-hidden="true"></span>', t('Hide board'));
    // The tooltip spells out the chord, which is the quicker way to do this.
    hide.dataset.shortcutId = 'toggle-pinboard';
    this.on(hide, 'click', () => this._emit('pinboard-hide'));
    const popOut = railButton('pinboard-rail__popout', '<span class="icon-open-in-new" aria-hidden="true"></span>', t('Pop out'));
    popOut.title = t('Open this board in its own window');
    popOut.hidden = true;
    this.on(popOut, 'click', () => this._emit('pinboard-popout'));
    top.append(hide, popOut);
    this._popOutButton = popOut;

    const tabbar = document.createElement('pinboard-tabbar');
    tabbar.setAttribute('orientation', 'vertical');

    const foot = document.createElement('div');
    foot.className = 'pinboard-rail__foot';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'pinboard-rail__add';
    add.title = t('Add a pin');
    add.setAttribute('aria-label', t('Add a pin'));
    add.setAttribute('aria-haspopup', 'menu');
    add.setAttribute('aria-expanded', 'false');
    add.innerHTML = '<span class="icon-plus" aria-hidden="true"></span>';
    this.on(add, 'click', () => this._emit('pinboard-add'));
    const dock = document.createElement('button');
    dock.type = 'button';
    dock.className = 'pinboard-rail__action pinboard-rail__dock';
    this.on(dock, 'click', () => this._emit('pinboard-dock', { docked: !this._docking.docked }));
    const keep = document.createElement('button');
    keep.type = 'button';
    keep.className = 'pinboard-rail__action pinboard-rail__keep';
    this.on(keep, 'click', () => this._setPinned(!this._pinned, true));
    // The chevron last, so it stays at the very foot whether or not the dock
    // toggle is offered.
    foot.append(dock, keep);
    this._addButton = add;
    this._dockButton = dock;
    this._keepButton = keep;

    // Room between the last tab and the `+`, given up first when the rail runs
    // short (.pinboard-rail__gap).
    const gap = document.createElement('div');
    gap.className = 'pinboard-rail__gap';
    gap.setAttribute('aria-hidden', 'true');

    inner.append(top, tabbar, gap, add, foot);
    this.append(inner);
    this._tabbar = tabbar;

    // Pointer, not mouse: a pen hovers too. A finger does not, and a touch
    // arriving here is a tap that is about to select something — opening under
    // it would move the thing being tapped.
    this.on(inner, 'pointerenter', (e) => {
      if (/** @type {PointerEvent} */ (e).pointerType === 'touch') return;
      this._cancelOpen();
      this._openTimer = setTimeout(() => {
        this._openTimer = null;
        this._setPeeking(true);
      }, OPEN_DELAY_MS);
    });
    this.on(inner, 'pointerleave', () => {
      this._cancelOpen();
      if (!this._keyboardInside()) this._setPeeking(false);
    });
    // Keyboard focus is someone reading the names, as surely as a resting
    // pointer is. A click focuses a button too, and must not hold the rail open
    // after the pointer has gone, so only a focus the browser would ring counts.
    this.on(inner, 'focusin', (e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      if (target.matches?.(':focus-visible')) this._setPeeking(true);
    });
    this.on(inner, 'focusout', (e) => {
      const next = /** @type {FocusEvent} */ (e).relatedTarget;
      if (next instanceof Node && inner.contains(next)) return;
      if (!inner.matches(':hover')) this._setPeeking(false);
    });

    this._sync();
    this._syncDock();
  }

  /**
   * @returns {boolean} Whether keyboard focus is somewhere in the rail.
   * @private
   */
  _keyboardInside() {
    const focused = document.activeElement;
    return !!focused && this.contains(focused) && focused.matches(':focus-visible');
  }

  /** @private */
  _cancelOpen() {
    if (this._openTimer) clearTimeout(this._openTimer);
    this._openTimer = null;
  }

  /**
   * @param {boolean} peeking - Whether the rail is open for now.
   * @private
   */
  _setPeeking(peeking) {
    if (this._peeking === peeking) return;
    this._peeking = peeking;
    this._sync();
  }

  /**
   * @param {boolean} pinned - Whether the rail is kept open.
   * @param {boolean} save - Whether this is the user's choice, to be kept.
   * @private
   */
  _setPinned(pinned, save) {
    if (save) void setWindowPref(PINNED_PREF, pinned);
    if (this._pinned === pinned) return;
    this._pinned = pinned;
    // Unpinning by the chevron leaves the pointer on the rail; it closes now,
    // and opens again only if the pointer rests there anew.
    this._peeking = false;
    this._sync();
  }

  /** @private */
  _sync() {
    const expanded = this._pinned || this._peeking;
    this.classList.toggle('is-pinned', this._pinned);
    this.classList.toggle('is-open', this._peeking && !this._pinned);
    this.classList.toggle('is-expanded', expanded);
    this._tabbar?.setLabelsShown?.(expanded);
    if (this._keepButton) {
      setToggle(this._keepButton, this._pinned, this._pinned
        ? { icon: 'icon-chevron-left', label: t('Hide names'), tooltip: t('Collapse to icons') }
        : { icon: 'icon-chevron-right', label: t('Show names'), tooltip: t('Keep names showing') });
    }
  }

  /** @private */
  _syncDock() {
    const dock = this._dockButton;
    if (!dock) return;
    const { offered, docked } = this._docking;
    dock.hidden = !offered;
    setToggle(dock, docked, docked
      ? { icon: 'icon-dock-over', label: t('Float on top'), tooltip: t('Float over the conversation') }
      : { icon: 'icon-dock-beside', label: t('Dock to side'), tooltip: t('Keep beside the conversation') });
  }

  /**
   * @param {string} type - Event name.
   * @param {object} [detail] - What goes with it.
   * @private
   */
  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
  }
}

customElements.define('pinboard-rail', PinboardRail);
