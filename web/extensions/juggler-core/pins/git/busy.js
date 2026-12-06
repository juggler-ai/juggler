//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The Git pin's sign of work: the app's juggler spinner, wherever the pin is
 * waiting on git for something it shows.
 *
 * {@link spinner} is the glyph alone, at the size of the text around it, for
 * a control or a row that stands for one piece of work (a pending file, the
 * commit button, a menu's row still being found); {@link waiting} is a
 * placeholder's, standing for content not read yet.
 *
 * {@link createBusy} is a pane's: a slot the pane lays in its own header —
 * beside a section's count, a file's name, a commit's id, at the end of a
 * bar — which holds a spinner for as long as any of the reads feeding the
 * pane is out, and is empty (and takes no room) otherwise. It stands in a
 * row, never over one, so it covers nothing. The region it watches is
 * `aria-busy` from the moment work starts; the picture waits
 * {@link SHOW_AFTER_MS} first, so the reads a busy tree makes on every save,
 * answered within a frame or two, draw nothing, and once drawn it stays
 * {@link MIN_SHOWN_MS}, so a read ending just after it appears does not flash it.
 * @module pins/git/busy
 */

import { createElement } from 'juggler/ui';

/** How long work must be out before its spinner is drawn, in milliseconds. */
const SHOW_AFTER_MS = 200;

/** The least time a drawn spinner stays, in milliseconds. */
const MIN_SHOWN_MS = 400;

/**
 * @param {string} [className] - More classes: `git-pin__spinner--lg` for a
 *   placeholder's, which stands for the content.
 * @returns {HTMLElement} A juggler spinner, hidden from assistive technology:
 *   whatever it stands in says what is happening.
 */
export function spinner(className = '') {
  const el = document.createElement('juggler-spinner');
  el.className = className ? `git-pin__spinner ${className}` : 'git-pin__spinner';
  // Not the status region the element makes itself by default: what it
  // stands in says it, as `aria-busy` or in words.
  el.setAttribute('role', 'none');
  el.setAttribute('aria-hidden', 'true');
  return el;
}

/**
 * @param {string} className - The placeholder's own class, which places it.
 * @param {string} words - What is being read ("Checking…").
 * @returns {HTMLElement} A placeholder for content not yet read: a large
 *   spinner over the words.
 */
export function waiting(className, words) {
  const el = createElement('div', `${className} git-pin__waiting`);
  el.setAttribute('role', 'status');
  el.append(spinner('git-pin__spinner--lg'), createElement('span', '', words));
  return el;
}

/**
 * @typedef {object} Busy
 * @property {HTMLElement} element - The slot; the pane lays it in a header,
 *   and may move it there again each time it draws the header anew.
 * @property {(key: unknown, on: boolean) => void} set - Say one piece of work,
 *   named by `key`, has started or ended. Setting what is already so is nothing.
 * @property {<T>(work: Promise<T>) => Promise<T>} track - Count `work` as out
 *   until it settles; it is returned as given.
 * @property {() => boolean} busy - Whether any work is out.
 */

/**
 * @param {HTMLElement} region - What the work updates: `aria-busy` while it is out.
 * @returns {Busy} Its sign of work.
 */
export function createBusy(region) {
  const element = createElement('span', 'git-pin__busy');
  element.setAttribute('aria-hidden', 'true');
  /** @type {Set<unknown>} */
  const out = new Set();
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let shownAt = 0;

  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const show = () => {
    clear();
    shownAt = performance.now();
    element.replaceChildren(spinner());
  };
  const hide = () => {
    clear();
    element.replaceChildren();
  };
  const draw = () => {
    const busy = out.size > 0;
    if (busy) region.setAttribute('aria-busy', 'true');
    else region.removeAttribute('aria-busy');
    element.toggleAttribute('data-busy', busy);
    if (busy) {
      // Work again before a drawn spinner's time is up keeps it; before one is
      // drawn, the wait already running stands.
      if (element.firstChild) clear();
      else if (timer === null) timer = setTimeout(show, SHOW_AFTER_MS);
    } else if (!element.firstChild) {
      clear();
    } else if (timer === null) {
      timer = setTimeout(hide, Math.max(0, MIN_SHOWN_MS - (performance.now() - shownAt)));
    }
  };

  /** @type {Busy['set']} */
  const set = (key, on) => {
    if (on === out.has(key)) return;
    if (on) out.add(key);
    else out.delete(key);
    draw();
  };

  return {
    element,
    set,
    track: (work) => {
      const key = {};
      set(key, true);
      void Promise.resolve(work).catch(() => {}).finally(() => set(key, false));
      return work;
    },
    busy: () => out.size > 0,
  };
}
