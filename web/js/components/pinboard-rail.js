//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * <pinboard-rail> — the docked board's left edge: the controls that put the
 * board away, the list of pins (components/pinboard-tabbar.js) with the `+`
 * straight after the last of them, where the next pin would go, and at its
 * foot the control that keeps it open.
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
 * Like the list it holds, it renders and reports: Hide, Pop out and `+` are
 * events for the panel to act on.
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
export const PINNED_PREF = 'juggler-pinboard-rail-pinned';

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

class PinboardRail extends JugglerElement {
  constructor() {
    super();
    /** @type {any} @private The list of pins. */
    this._tabbar = null;
    /** @type {HTMLButtonElement|null} @private */
    this._addButton = null;
    /** @type {HTMLButtonElement|null} @private */
    this._pinButton = null;
    /** @type {HTMLButtonElement|null} @private */
    this._popOutButton = null;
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
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'pinboard-rail__pin';
    this.on(pin, 'click', () => this._setPinned(!this._pinned, true));
    foot.append(pin);
    this._addButton = add;
    this._pinButton = pin;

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
    const pin = this._pinButton;
    if (pin) {
      const label = this._pinned ? t('Collapse to icons') : t('Keep names showing');
      pin.title = label;
      pin.setAttribute('aria-label', label);
      pin.setAttribute('aria-pressed', String(this._pinned));
      pin.innerHTML = this._pinned
        ? '<span class="icon-chevron-left" aria-hidden="true"></span>'
        : '<span class="icon-chevron-right" aria-hidden="true"></span>';
    }
  }

  /**
   * @param {string} type - Event name.
   * @private
   */
  _emit(type) {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true }));
  }
}

customElements.define('pinboard-rail', PinboardRail);
