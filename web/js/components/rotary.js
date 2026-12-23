//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The app's level control: a dial turned by dragging up or down, over a hidden
 * range input that takes the keyboard (arrow keys, Home/End) and tells a screen
 * reader. Settings' volumes and the Soundscape Lab's levels are drawn with it;
 * styled by `css/patterns/rotary.css`.
 *
 * The default dial stands over its label. `size: 'sm'` is a compact dial for a
 * row or a toolbar, with its label and value beside it.
 * @module components/rotary
 */

/**
 * @typedef {object} Rotary
 * @property {HTMLLabelElement} element - The control: the dial, its input and its label.
 * @property {HTMLInputElement} input - The hidden range input, the focus target.
 * @property {(v: number) => void} setValue - Set the value quietly, clamped to the range; calls nothing.
 * @property {() => number} value - The value.
 */

/** How far, in pixels, a drag travels to turn the dial through its whole range. */
const DRAG_SPAN = 140;

/**
 * @param {object} options
 * @param {string} options.label - What it sets; its accessible name, and shown beside the dial.
 * @param {number} options.value - The starting value.
 * @param {number} [options.min] - Lowest value (default 0).
 * @param {number} [options.max] - Highest value (default 1).
 * @param {number} [options.step] - Step, which the keyboard moves by (default 0.01).
 * @param {'sm'} [options.size] - A compact dial with its label beside it.
 * @param {(v: number) => string} [options.format] - The value as words, shown under the label
 *   and said by a screen reader; without it no value is shown.
 * @param {string} [options.title] - A tooltip, saying more.
 * @param {(v: number) => void} [options.onInput] - Each change by the user, while it happens.
 * @param {() => void} [options.onRelease] - The user let go: a drag ended or a key changed it.
 * @returns {Rotary} The control.
 */
export function createRotary({ label, value, min = 0, max = 1, step = 0.01, size, format, title, onInput, onRelease }) {
  const wrap = /** @type {HTMLLabelElement} */ (document.createElement('label'));
  wrap.className = size === 'sm' ? 'rotary rotary-sm' : 'rotary';
  if (title) wrap.title = title;

  const knob = document.createElement('span');
  knob.className = 'rotary-knob';
  const outer = document.createElement('span');
  outer.className = 'rotary-outer';
  const inner = document.createElement('span');
  inner.className = 'rotary-inner';
  const tick = document.createElement('span');
  tick.className = 'rotary-tick';
  knob.append(outer, inner, tick);

  const input = document.createElement('input');
  input.type = 'range';
  input.className = 'rotary-input u-visually-hidden';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.setAttribute('aria-label', label);
  input.setAttribute('orient', 'vertical');

  const text = document.createElement('span');
  text.className = 'rotary-text';
  const name = document.createElement('span');
  name.className = 'rotary-label';
  name.textContent = label;
  text.appendChild(name);
  /** @type {HTMLSpanElement | null} */
  let readout = null;
  if (format) {
    readout = document.createElement('span');
    readout.className = 'rotary-value';
    text.appendChild(readout);
  }

  const span = max - min || 1;
  const setValue = (/** @type {number} */ v) => {
    const clamped = Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));
    input.value = String(clamped);
    const settled = Number(input.value);
    knob.style.setProperty('--rotary-angle', `${120 + (((settled - min) / span) * 300)}deg`);
    if (format && readout) {
      const words = format(settled);
      readout.textContent = words;
      input.setAttribute('aria-valuetext', words);
    }
  };

  let dragStartY = 0;
  let dragStartValue = 0;
  let dragging = false;
  /** @type {number | null} */
  let activePointerId = null;

  input.addEventListener('input', () => {
    setValue(Number(input.value));
    onInput?.(Number(input.value));
  });
  input.addEventListener('change', () => onRelease?.());

  // The move/end listeners live on window, not the knob, so a drag keeps
  // tracking the finger after it leaves the small dial — pointer capture is
  // unreliable in the mobile WebView, so nothing depends on it to hold.
  const onMove = (/** @type {PointerEvent} */ e) => {
    if (e.pointerId !== activePointerId) return;
    const dy = dragStartY - e.clientY;
    if (Math.abs(dy) > 2) dragging = true;
    const before = Number(input.value);
    setValue(dragStartValue + ((dy / DRAG_SPAN) * span));
    if (Number(input.value) !== before) onInput?.(Number(input.value));
  };
  const endDrag = (/** @type {PointerEvent} */ e) => {
    if (e.pointerId !== activePointerId) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    if (knob.hasPointerCapture(activePointerId)) knob.releasePointerCapture(activePointerId);
    activePointerId = null;
    if (e.type === 'pointercancel') return;
    if (!dragging) input.focus();
    onRelease?.();
  };

  knob.addEventListener('pointerdown', (e) => {
    if (activePointerId !== null) return;
    activePointerId = e.pointerId;
    dragging = false;
    dragStartY = e.clientY;
    dragStartValue = Number(input.value);
    try { knob.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    e.preventDefault();
  });

  setValue(value);
  wrap.appendChild(knob);
  wrap.appendChild(input);
  wrap.appendChild(text);
  return { element: wrap, input, setValue, value: () => Number(input.value) };
}
