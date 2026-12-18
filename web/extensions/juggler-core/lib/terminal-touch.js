//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Swiping to scroll a terminal, which xterm.js 6 does not do on its own: its
 * scrollable element follows the wheel and the scrollbar, and nothing follows
 * a finger.
 * @module juggler-core/lib/terminal-touch
 */

/** How far a finger moves before a touch is a swipe rather than a tap, in pixels. */
const SLOP_PX = 8;
/** The slowest flick that carries on once the finger lifts, in pixels a millisecond. */
const FLING_MIN_SPEED = 0.3;
/** The speed a flick stops at, in pixels a millisecond. */
const FLING_STOP_SPEED = 0.02;
/** How quickly a flick slows: its speed falls by e every this many milliseconds. */
const FLING_DECAY_MS = 325;
/** How much of the finger's recent movement its speed is measured over, in milliseconds. */
const VELOCITY_WINDOW_MS = 100;
/** A wheel event's `deltaMode` for a delta in lines. */
const DOM_DELTA_LINE = 1;

/**
 * Scroll term by a one-finger swipe over screen, a flick carrying on and
 * slowing once the finger lifts. What scrolls is what the wheel would scroll:
 * the scrollback, or — for a full-screen program, or one that asked for the
 * mouse — that program, by wheel steps xterm.js turns into its keys or mouse
 * reports. A tap is left alone, so it still focuses the terminal, as is a
 * touch on the scrollbar, which drags its slider.
 * @param {any} term - The xterm.js terminal, opened in screen.
 * @param {HTMLElement} screen - The element it is drawn in.
 * @returns {() => void} Stops following.
 */
export function followTouchScroll(term, screen) {
  /** @type {{id: number, startY: number, lastY: number, moved: boolean, samples: {t: number, y: number}[]}|null} */
  let touch = null;
  /** Pixels moved and not yet scrolled by, as less than a line. */
  let carry = 0;
  /** @type {number|null} */
  let flingFrame = null;

  const lineHeight = () => {
    const rows = term.rows || 1;
    const drawn = /** @type {HTMLElement|null} */ (term.element?.querySelector('.xterm-screen'));
    const height = drawn?.clientHeight ? drawn.clientHeight / rows : 0;
    return height > 0 ? height : 16;
  };

  /**
   * Scroll by lines: positive towards the end.
   * @param {number} lines - Whole lines.
   */
  const scrollLines = (lines) => {
    if (!lines) return;
    if (term.buffer.active.type === 'normal' && term.modes.mouseTrackingMode === 'none') {
      term.scrollLines(lines);
      return;
    }
    // No scrollback to move: the program on screen is what scrolls, as the
    // wheel would scroll it, a step a line.
    const target = term.element;
    if (!target) return;
    for (let i = 0; i < Math.abs(lines); i++) {
      target.dispatchEvent(new window.WheelEvent('wheel', {
        deltaY: Math.sign(lines), deltaMode: DOM_DELTA_LINE, bubbles: true, cancelable: true,
      }));
    }
  };

  /**
   * The finger moved by dy pixels: up (negative) moves towards the end.
   * @param {number} dy - The movement.
   */
  const scrollByPixels = (dy) => {
    carry -= dy;
    const height = lineHeight();
    const lines = Math.trunc(carry / height);
    carry -= lines * height;
    scrollLines(lines);
  };

  const stopFling = () => {
    if (flingFrame !== null) cancelAnimationFrame(flingFrame);
    flingFrame = null;
  };

  /**
   * Carry a flick on, slowing, at velocity pixels a millisecond.
   * @param {number} velocity - Its speed and direction, as a finger moves.
   */
  const fling = (velocity) => {
    let v = velocity;
    let last = performance.now();
    const step = (/** @type {number} */ now) => {
      const dt = Math.max(0, now - last);
      last = now;
      scrollByPixels(v * dt);
      v *= Math.exp(-dt / FLING_DECAY_MS);
      flingFrame = Math.abs(v) < FLING_STOP_SPEED ? null : requestAnimationFrame(step);
    };
    flingFrame = requestAnimationFrame(step);
  };

  /** @param {TouchEvent} e */
  const onStart = (e) => {
    stopFling();
    const target = /** @type {Element|null} */ (e.target instanceof Element ? e.target : null);
    if (e.touches.length !== 1 || target?.closest('.scrollbar')) {
      touch = null;
      return;
    }
    const finger = e.touches.item(0);
    if (!finger) return;
    touch = { id: finger.identifier, startY: finger.clientY, lastY: finger.clientY, moved: false, samples: [{ t: e.timeStamp, y: finger.clientY }] };
    carry = 0;
  };

  /** @param {TouchEvent} e */
  const onMove = (e) => {
    if (!touch) return;
    const finger = Array.from(e.changedTouches).find((candidate) => candidate.identifier === touch?.id);
    if (!finger) return;
    if (!touch.moved) {
      if (Math.abs(finger.clientY - touch.startY) < SLOP_PX) return;
      touch.moved = true;
    }
    // A swipe here is the terminal's: not the page's, and not a selection.
    e.preventDefault();
    scrollByPixels(finger.clientY - touch.lastY);
    touch.lastY = finger.clientY;
    const samples = touch.samples;
    samples.push({ t: e.timeStamp, y: finger.clientY });
    while (samples.length > 2 && e.timeStamp - (samples[0]?.t ?? e.timeStamp) > VELOCITY_WINDOW_MS) samples.shift();
  };

  /** @param {TouchEvent} e */
  const onEnd = (e) => {
    const ended = touch;
    touch = null;
    if (!ended?.moved || e.type === 'touchcancel') return;
    const first = ended.samples[0];
    const last = ended.samples[ended.samples.length - 1];
    if (!first || !last || last.t <= first.t || e.timeStamp - last.t > VELOCITY_WINDOW_MS) return;
    const velocity = (last.y - first.y) / (last.t - first.t);
    if (Math.abs(velocity) >= FLING_MIN_SPEED) fling(velocity);
  };

  screen.addEventListener('touchstart', onStart, { passive: true });
  screen.addEventListener('touchmove', onMove, { passive: false });
  screen.addEventListener('touchend', onEnd, { passive: true });
  screen.addEventListener('touchcancel', onEnd, { passive: true });
  return () => {
    stopFling();
    screen.removeEventListener('touchstart', onStart);
    screen.removeEventListener('touchmove', onMove);
    screen.removeEventListener('touchend', onEnd);
    screen.removeEventListener('touchcancel', onEnd);
  };
}
