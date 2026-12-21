//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Spotlight — a ring drawn over one control, so a guide can say "it's here"
 * rather than describe where to look.
 *
 * A control takes part by carrying `data-help-anchor="<name>"`, one of the
 * names in {@link HELP_ANCHORS}. Several elements may carry one name (every
 * conversation tab has its own strategy picker); the first one actually on
 * screen is the one ringed. One that is not on screen — folded into the
 * header's "…" menu, hidden by the touch layout, in a conversation not shown,
 * or simply not in this window — is not ringed, and {@link spotlight} says so,
 * so its caller can tell the user instead of ringing nothing.
 *
 * There is one ring at a time. It goes away on the next click or key press
 * anywhere, Escape included, and when the window loses focus. Its look, and
 * its answer to reduced motion, are in `css/components/help-spotlight.css`.
 * @module services/spotlight
 */

/**
 * Every anchor, by name, and the control that carries it. A name here must be
 * on that control's markup; the help guide's links may name only these.
 * @type {Readonly<Record<string, string>>}
 */
export const HELP_ANCHORS = Object.freeze({
  'strategy-picker': 'the strategy picker under the message box',
  'model-picker': 'the model picker under the message box',
  'context-meter': 'the token meter in the conversation footer',
  'help-button': 'the header\u2019s Help button',
  'pinboard-rail': 'the docked Pinboard\u2019s rail of pins',
  'composer': 'the message box',
  'stop-button': 'the Stop button shown while a turn runs',
  'thread-columns': 'a sub-thread\u2019s column',
  'transcript-detail': 'the header\u2019s Transcript detail button',
});

/** @type {(() => void)|null} Puts away the ring showing, if any. */
let dismissCurrent = null;

/**
 * @param {Element} el
 * @returns {boolean} Whether it takes up room on screen and is not hidden.
 */
function onScreen(el) {
  if (!el.isConnected || el.getClientRects().length === 0) return false;
  const rect = el.getBoundingClientRect();
  if (!(rect.width > 0) || !(rect.height > 0)) return false;
  return getComputedStyle(el).visibility !== 'hidden';
}

/**
 * @param {string} name - An anchor name.
 * @param {ParentNode} [root] - Where to look.
 * @returns {HTMLElement|null} The first element carrying it that is on screen.
 */
function findAnchor(name, root = document) {
  if (!Object.hasOwn(HELP_ANCHORS, name)) return null;
  for (const el of root.querySelectorAll(`[data-help-anchor="${name}"]`)) {
    if (onScreen(el)) return /** @type {HTMLElement} */ (el);
  }
  return null;
}

/** Put away the ring showing, if any. */
export function dismissSpotlight() {
  dismissCurrent?.();
}

/**
 * Ring a control: scroll it into view and draw the ring over it.
 * @param {string} name - An anchor name ({@link HELP_ANCHORS}).
 * @returns {boolean} Whether it was on screen to ring.
 */
export function spotlight(name) {
  return drawRing(findAnchor(name), name);
}

/**
 * Ring one element in particular: the message box a draft was just put in,
 * of the several a window may show.
 * @param {HTMLElement|null} el - The element.
 * @returns {boolean} Whether it was on screen to ring.
 */
export function spotlightElement(el) {
  return drawRing(el && onScreen(el) ? el : null, el?.dataset.helpAnchor ?? '');
}

/**
 * @param {HTMLElement|null} target - What to ring, or null for nothing.
 * @param {string} name - Its anchor name, for the ring's `data-anchor`.
 * @returns {boolean} Whether there was something to ring.
 */
function drawRing(target, name) {
  dismissSpotlight();
  if (!target) return false;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduced ? 'auto' : 'smooth' });

  const ring = document.createElement('div');
  ring.className = 'help-spotlight';
  ring.dataset.anchor = name;
  ring.setAttribute('aria-hidden', 'true');
  const place = () => {
    const r = target.getBoundingClientRect();
    // Just outside the control, so its own border still shows.
    const pad = 4;
    ring.style.left = `${r.left - pad}px`;
    ring.style.top = `${r.top - pad}px`;
    ring.style.width = `${r.width + pad * 2}px`;
    ring.style.height = `${r.height + pad * 2}px`;
  };
  place();
  document.body.appendChild(ring);

  const controller = new AbortController();
  const { signal } = controller;
  const end = () => {
    controller.abort();
    ring.remove();
    if (dismissCurrent === end) dismissCurrent = null;
  };
  dismissCurrent = end;
  // Capture, so a handler that stops propagation still lets the ring go.
  document.addEventListener('pointerdown', end, { capture: true, signal });
  document.addEventListener('keydown', end, { capture: true, signal });
  window.addEventListener('blur', end, { signal });
  window.addEventListener('scroll', place, { capture: true, passive: true, signal });
  window.addEventListener('resize', place, { signal });
  return true;
}
