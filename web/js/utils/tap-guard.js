//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * TapGuard - protection against stray finger taps on a strip of buttons.
 *
 * On a phone, a touch meant to start a scroll often lands as a tap, and a strip
 * whose buttons swap in place (a turn starting or ending, a remote client
 * finishing its load) puts a new button under a finger already on its way to
 * the old one. A slow phone makes both worse: it delivers queued touches late,
 * against whatever layout is on screen by then. Two guards, both for touch
 * only — a mouse click, a key press and a programmatic `click()` pass
 * untouched:
 *
 * - **Fresh buttons.** A tap on a button that appeared after the finger came
 *   down, or within `FRESH_TAP_MS` before it, is dropped. Appearance is stamped
 *   by the owner (`markShown`) on whatever it reveals — a row, a button, the
 *   whole strip when it connects — and covers every button inside it. The
 *   press is dated by its event's own timestamp, so a touch a busy phone
 *   delivers late is still judged by when the finger landed.
 * - **Tap again to confirm.** A button marked `data-tap-confirm="<prompt>"`
 *   needs two taps: the first arms it (class `is-tap-armed`, which the owner's
 *   stylesheet uses to show the prompt in place of its label), the second runs
 *   it. A press anywhere else, `TAP_CONFIRM_WINDOW_MS` without the second tap,
 *   or the owner calling `disarm()` puts it back.
 *
 * Both act in the capture phase on the root, so a blocked tap never reaches the
 * button's own `click` listeners and those need no knowledge of the guard.
 */

/** How long a revealed button ignores taps, in ms. */
export const FRESH_TAP_MS = 400;

/** How long an armed button waits for its confirming tap, in ms. */
const TAP_CONFIRM_WINDOW_MS = 3000;

/** Class on a button waiting for its confirming tap. */
export const ARMED_CLASS = 'is-tap-armed';

export class TapGuard {
  /**
   * The clock appearances and presses are dated on. Replaceable so a test can
   * step past `FRESH_TAP_MS` without waiting for it.
   * @type {() => number}
   */
  now = () => performance.now();

  /**
   * How long ago a press landed, by its event's own timestamp: a touch a busy
   * phone delivers late is judged by when the finger came down, not when the
   * page got round to it. The lag is behind performance.now() — engines that
   * still report epoch milliseconds come out at no lag. Replaceable alongside
   * `now`: a test stepping `now` by hand must not have real time passing in
   * the dispatch carried onto its clock.
   * @type {(e: Event) => number}
   */
  pressLag = (e) => {
    const lag = Math.max(0, performance.now() - e.timeStamp);
    return lag < 60_000 ? lag : 0;
  };

  /** @type {WeakMap<Element, number>} */
  _shownAt = new WeakMap();

  /**
   * When the last press on the root landed, on `now`'s clock.
   * @type {number|null}
   */
  _downAt = null;

  /** @type {string} */
  _downType = '';

  /** @type {HTMLButtonElement|null} */
  _armed = null;

  /**
   * The armed button's own aria-label, to put back on disarm.
   * @type {string|null}
   */
  _armedAriaLabel = null;

  /** @type {ReturnType<typeof setTimeout>|null} */
  _armTimer = null;

  /** @type {boolean} */
  _attached = false;

  /**
   * @param {HTMLElement} root - The strip whose buttons are guarded.
   */
  constructor(root) {
    this._root = root;
    this._onDown = this._onDown.bind(this);
    this._onClick = this._onClick.bind(this);
    this._onDocDown = this._onDocDown.bind(this);
  }

  /** Start guarding. Idempotent. */
  attach() {
    if (this._attached) return;
    this._attached = true;
    this._root.addEventListener('pointerdown', this._onDown, true);
    this._root.addEventListener('click', this._onClick, true);
  }

  /** Stop guarding, disarming any armed button. Idempotent. */
  detach() {
    this.disarm();
    if (!this._attached) return;
    this._attached = false;
    this._root.removeEventListener('pointerdown', this._onDown, true);
    this._root.removeEventListener('click', this._onClick, true);
  }

  /**
   * Record that `el` has just come into view, so taps on any button inside it
   * are dropped for a moment.
   * @param {Element|null|undefined} el
   */
  markShown(el) {
    if (el) this._shownAt.set(el, this.now());
  }

  /** The button waiting for its confirming tap, or null. */
  get armed() {
    return this._armed;
  }

  /** Put an armed button back to its plain state. Safe when none is armed. */
  disarm() {
    const btn = this._armed;
    if (!btn) return;
    this._armed = null;
    if (this._armTimer) clearTimeout(this._armTimer);
    this._armTimer = null;
    document.removeEventListener('pointerdown', this._onDocDown, true);
    btn.classList.remove(ARMED_CLASS);
    if (this._armedAriaLabel !== null) btn.setAttribute('aria-label', this._armedAriaLabel);
    this._armedAriaLabel = null;
  }

  /**
   * Disarm when the armed button can no longer be pressed: hidden, disabled or
   * gone. The owner calls this after each redraw.
   */
  disarmIfUnavailable() {
    const btn = this._armed;
    if (btn && (!btn.isConnected || btn.disabled || btn.closest('.hidden'))) this.disarm();
  }

  /**
   * @param {PointerEvent} e
   * @private
   */
  _onDown(e) {
    this._downType = e.pointerType || '';
    this._downAt = this.now() - this.pressLag(e);
  }

  /**
   * @param {PointerEvent} e - The press that may land outside the armed button.
   * @private
   */
  _onDocDown(e) {
    if (this._armed && !this._armed.contains(/** @type {Node} */ (e.target))) this.disarm();
  }

  /**
   * @param {MouseEvent} e
   * @private
   */
  _onClick(e) {
    const btn = /** @type {HTMLButtonElement|null} */ (
      /** @type {Element} */ (e.target).closest?.('button'));
    if (!btn || !this._root.contains(btn) || !this._isTouch(e)) return;

    if (this._isFresh(btn)) {
      this._block(e);
      return;
    }
    if (!btn.hasAttribute('data-tap-confirm')) return;
    if (this._armed === btn) {
      this.disarm();
      return;
    }
    this._block(e);
    this._arm(btn);
  }

  /**
   * Whether this click came from a finger. A keyboard or programmatic click
   * (`detail` 0) never does. Engines whose `click` is a plain MouseEvent carry
   * no `pointerType`, so the press that led to it decides.
   * @param {MouseEvent} e
   * @returns {boolean} True for a tap.
   * @private
   */
  _isTouch(e) {
    if (e.detail === 0) return false;
    const type = 'pointerType' in e ? /** @type {PointerEvent} */ (e).pointerType : '';
    return (type || this._downType) === 'touch';
  }

  /**
   * Whether the press behind this tap landed before, or just after, `btn` or
   * anything around it came into view.
   * @param {Element} btn
   * @returns {boolean} True when the tap should be dropped.
   * @private
   */
  _isFresh(btn) {
    const downAt = this._downAt ?? this.now();
    for (let el = /** @type {Element|null} */ (btn); el; el = el.parentElement) {
      const shownAt = this._shownAt.get(el);
      if (shownAt !== undefined && downAt - shownAt < FRESH_TAP_MS) return true;
      if (el === this._root) break;
    }
    return false;
  }

  /**
   * @param {HTMLButtonElement} btn
   * @private
   */
  _arm(btn) {
    this.disarm();
    this._armed = btn;
    btn.classList.add(ARMED_CLASS);
    // A button that names itself by aria-label would go on announcing its
    // action while it shows the confirm prompt.
    const confirmText = btn.getAttribute('data-tap-confirm');
    if (btn.hasAttribute('aria-label') && confirmText) {
      this._armedAriaLabel = btn.getAttribute('aria-label');
      btn.setAttribute('aria-label', confirmText);
    }
    document.addEventListener('pointerdown', this._onDocDown, true);
    this._armTimer = setTimeout(() => this.disarm(), TAP_CONFIRM_WINDOW_MS);
  }

  /**
   * @param {Event} e
   * @private
   */
  _block(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}
