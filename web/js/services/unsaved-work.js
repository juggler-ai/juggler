//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What this page holds that the user has not saved anywhere: edits to a file
 * made in a pin, which no conversation keeps. (A composer's typing is not here:
 * it is a draft, rescued into its conversation, by services/draft-close-flush.js.)
 *
 * Whatever is about to take the page asks here first — a window close or a
 * quit (through the close handshake), a browser tab closing, a reload this page
 * chooses to make — so it can say what would be lost, by name, before it goes.
 * A copy of each edit is kept on the server as well (services/edit-recovery.js),
 * which is what saves it when the page goes without being able to ask.
 * @module services/unsaved-work
 */

import { flushEditRecovery, flushEditRecoveryOnHide } from './edit-recovery.js';
import { isDesktopWindow } from '../../sdk/lib/window-control.js';
import { uiPort } from './ui-port.js';
import { t } from '../../sdk/lib/i18n.js';

/**
 * @typedef {() => string[]} UnsavedWorkSource
 * Names what one part of the page holds unsaved, as the user would know it (a
 * file name), asked at the moment of the question.
 */

/** @type {Set<UnsavedWorkSource>} */
const sources = new Set();

/**
 * Add a part of the page that can hold unsaved work.
 * @param {UnsavedWorkSource} source - Names what it holds.
 * @returns {() => void} Removes it again.
 */
export function registerUnsavedWork(source) {
  sources.add(source);
  return () => { sources.delete(source); };
}

/**
 * Name everything this page holds unsaved. A source that throws is taken to
 * hold nothing, so it can never stop a close.
 * @returns {string[]} The names, in the order the sources were added.
 */
export function listUnsavedWork() {
  /** @type {string[]} */
  const names = [];
  for (const source of sources) {
    try {
      names.push(...source());
    } catch (err) {
      console.error('[unsaved-work] A source failed to say what it holds:', err);
    }
  }
  return names;
}

/**
 * Make sure each unsaved edit has its copy kept, then name them: what the close
 * handshake does before the page goes.
 * @returns {Promise<string[]>} The names, as {@link listUnsavedWork}.
 */
export async function keepUnsavedWork() {
  await flushEditRecovery();
  return listUnsavedWork();
}

/**
 * Guard a browser tab: closing or reloading it while it holds unsaved work has
 * the browser ask first (its own words — a page may not choose them), and a
 * page going anyway sends the copies still settling. A desktop window asks
 * through the app's close handshake instead, so it is not asked twice.
 * @param {{target?: EventTarget, isDesktop?: () => boolean}} [opts] - Where to
 *   listen, and whether this is a desktop window; a test passes stand-ins.
 * @returns {() => void} Stops guarding.
 */
export function installUnloadGuard({ target = window, isDesktop = isDesktopWindow } = {}) {
  /** @param {Event} event */
  const onBeforeUnload = (event) => {
    if (isDesktop() || listUnsavedWork().length === 0) return;
    event.preventDefault();
    // Older engines ask only when this is set.
    /** @type {any} */ (event).returnValue = '';
  };
  const onPageHide = () => { flushEditRecoveryOnHide(); };
  target.addEventListener('beforeunload', onBeforeUnload);
  target.addEventListener('pagehide', onPageHide);
  return () => {
    target.removeEventListener('beforeunload', onBeforeUnload);
    target.removeEventListener('pagehide', onPageHide);
  };
}

/**
 * The sentence that names what is unsaved: the file when there is one, how
 * many when there are more. The desktop app's own close question says the same.
 * @param {string[]} names - What is unsaved.
 * @returns {string} The sentence.
 */
export function unsavedWorkSentence(names) {
  return t('{n, plural, one {{name} has unsaved changes.} other {# files have unsaved changes.}}', {
    n: names.length, name: names.length === 1 ? names[0] : '',
  });
}

/**
 * Ask before this page is replaced — moved to another project — while it holds
 * unsaved work, having kept a copy of it first. A page that holds none, or has
 * no UI to ask with, goes ahead unasked.
 * @param {import('./ui-port.js').UiPort['confirm']|undefined} [ask] - How to ask.
 * @returns {Promise<boolean>} Whether to go ahead.
 */
export async function confirmLeavingUnsavedWork(ask = uiPort()?.confirm) {
  const names = await keepUnsavedWork();
  if (!names.length || !ask) return true;
  return (await ask(unsavedWorkSentence(names), t('Leave this project?'), {
    confirmText: t('Leave anyway'), danger: true,
  })) === true;
}
