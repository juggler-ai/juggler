//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * shortcut-store — where the user's keyboard shortcuts are kept, and the one
 * way they are changed.
 *
 * Shortcuts belong to the keyboard in front of the user, so they are kept per
 * computer, never per project or conversation, and they reach the shortcut
 * table (services/key-shortcut-manager.js) through
 * {@link KeyShortcutManager#replaceOverrides}. Where they are kept depends on
 * what is showing the page:
 *
 * - **A desktop-app window** whose app keeps them (window-control.js
 *   `hostKeepsShortcuts`). The app stores them in this computer's
 *   settings.json, applies the ones it dispatches itself (⌘1–9, ⌃Tab, the macOS
 *   menu) and tells every window it hosts when they change — including windows
 *   showing a server on another computer, so a key means the same thing in all
 *   of them. Such a window reads them, but only a window on this computer's own
 *   server changes them: a page another computer sent never rewrites this one's
 *   keys ({@link shortcutsEditable}). A Device preference is the warm cache, so
 *   the first keypress after a load already has the user's keys.
 * - **Anything else** — a browser tab, or a window of an app too old to keep
 *   them — keeps them as the `Machine` preference (services/prefs.js). A browser
 *   viewing from another machine keeps its own copy there, starting from the
 *   server machine's.
 *
 * The stored value is a {@link ShortcutOverrides}: only what the user changed,
 * split by platform family, so a Mac viewing a Windows desktop's set reads only
 * the Mac half.
 * @module services/shortcut-store
 */

import keyShortcutManager, { isMac } from './key-shortcut-manager.js';
import {
  cachedMachinePref, setMachinePref, reconcilePref, getDevicePref, setDevicePref, isRemoteViewer,
} from './prefs.js';
import { hostKeepsShortcuts, windowControlURL } from '../../sdk/lib/window-control.js';

/** @typedef {import('./key-shortcut-manager.js').KeyBinding} KeyBinding */
/** @typedef {import('./key-shortcut-manager.js').ShortcutOverrides} ShortcutOverrides */

/** The preference holding the {@link ShortcutOverrides}, in the Machine and Device realms. */
export const SHORTCUTS_PREF = 'juggler-shortcuts';

/** Fired by prefs.js when the Machine realm's value differs from the cache. */
const PREF_EVENT = 'juggler:shortcuts-pref-changed';

/**
 * Dispatched on window by the desktop app whenever this computer's shortcuts
 * change, from any window: `detail.overrides` is the whole stored set.
 */
export const APP_SHORTCUTS_EVENT = 'juggler:shortcuts-changed';

/**
 * How the store reaches the desktop app. A seam for tests: the real one asks
 * window-control.js, whose answer is fixed when the page loads.
 * @typedef {object} ShortcutTransport
 * @property {() => boolean} keptByApp - Whether the app hosting the page keeps the shortcuts.
 * @property {(action: string, body?: object) => Promise<any>} post - POST an
 *   action to the app; resolves with the parsed reply, or null.
 */

/** @type {ShortcutTransport} */
const nativeTransport = {
  keptByApp: hostKeepsShortcuts,
  async post(action, body) {
    const url = windowControlURL(action);
    if (!url) return null;
    // A plain-text body keeps the request a simple one: the control endpoint
    // answers no preflight for a JSON content type.
    const resp = await fetch(url, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
    if (!resp.ok) return null;
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  },
};

/** @type {ShortcutTransport} */
let transport = nativeTransport;

/** @type {(() => void)|null} Undoes {@link startShortcutStore}. */
let stopStore = null;

/**
 * Begin following this computer's shortcuts: adopt what is known now, then what
 * the store says, and keep adopting whatever changes. Each page calls it once,
 * at boot; later calls do nothing.
 * @returns {Promise<void>} Resolves once the store's answer has been read and
 *   adopted. A page need not wait for it; a test does, so no read is still in
 *   flight — and writing the cache cell the Machine realm mirrors into — when
 *   the next case starts.
 */
export function startShortcutStore() {
  if (stopStore || typeof window === 'undefined') return Promise.resolve();
  if (transport.keptByApp()) {
    keyShortcutManager.replaceOverrides(getDevicePref(SHORTCUTS_PREF, null));
    /** @param {Event} e */
    const onPush = (e) => { adopt(/** @type {CustomEvent} */ (e).detail?.overrides); };
    window.addEventListener(APP_SHORTCUTS_EVENT, onPush);
    stopStore = () => window.removeEventListener(APP_SHORTCUTS_EVENT, onPush);
    return transport.post('shortcuts').then((reply) => {
      if (reply && 'overrides' in reply) adopt(reply.overrides);
      return reportNative();
    }).catch(() => {});
  }
  keyShortcutManager.replaceOverrides(cachedMachinePref(SHORTCUTS_PREF, null));
  const onPref = () => adopt(cachedMachinePref(SHORTCUTS_PREF, null));
  window.addEventListener(PREF_EVENT, onPref);
  stopStore = () => window.removeEventListener(PREF_EVENT, onPref);
  return reconcilePref('machine', SHORTCUTS_PREF, PREF_EVENT).then(() => {}, () => {});
}

/**
 * Put a stored set in force, and in a desktop window refresh the warm cache.
 * @param {unknown} stored
 */
function adopt(stored) {
  keyShortcutManager.replaceOverrides(stored);
  if (!transport.keptByApp()) return;
  const all = keyShortcutManager.overrides();
  setDevicePref(SHORTCUTS_PREF, isEmpty(all) ? null : all);
}

/**
 * Whether this page may change the shortcuts. Everywhere but a desktop window
 * showing another computer's server, whose keys are this computer's and are
 * changed from one of its own windows.
 * @returns {boolean} True when the editor may save.
 */
export function shortcutsEditable() {
  return !(transport.keptByApp() && isRemoteViewer());
}

/**
 * Whether the shortcuts are this computer's (kept by the desktop app) rather
 * than this browser's: what the editor tells the user they are changing.
 * @returns {boolean} True in a window of an app that keeps them.
 */
export function shortcutsKeptByApp() {
  return transport.keptByApp();
}

/**
 * Give a command the user's own keys on this platform, or restore its shipped
 * ones, and save the change.
 * @param {string} id - The command.
 * @param {KeyBinding[]|null} bindings - Its keys (empty leaves it unbound), or
 *   null for its shipped keys.
 * @returns {Promise<void>} Resolves once the change has been sent.
 */
export function setShortcut(id, bindings) {
  return setShortcuts({ [id]: bindings });
}

/**
 * Change several commands' keys at once, saved as one change: a key taken from
 * one command and given to another.
 * @param {Record<string, KeyBinding[]|null>} changes - Command id → its keys
 *   (empty leaves it unbound), or null for its shipped keys.
 * @returns {Promise<void>} Resolves once the change has been sent.
 */
export function setShortcuts(changes) {
  if (!shortcutsEditable()) return Promise.resolve();
  for (const [id, bindings] of Object.entries(changes)) keyShortcutManager.setBindings(id, bindings, isMac());
  return persist();
}

/**
 * Restore every command's shipped keys on this platform, and save that. The
 * other platform family's keys are left alone: they belong to another keyboard.
 * @returns {Promise<void>} Resolves once the change has been sent.
 */
export function resetAllShortcuts() {
  if (!shortcutsEditable()) return Promise.resolve();
  const all = keyShortcutManager.overrides();
  all[isMac() ? 'mac' : 'other'] = {};
  keyShortcutManager.replaceOverrides(all);
  return persist();
}

/** @type {Promise<void>} The last save, which the next one waits for. */
let saving = Promise.resolve();

/**
 * Save the set in force where this page keeps it. Saves go one at a time, each
 * reading the set when its turn comes, so the last one sent is the latest set
 * however quickly the changes come.
 * @returns {Promise<void>} Resolves once it has been sent.
 */
function persist() {
  saving = saving.then(saveNow, saveNow);
  return saving;
}

/**
 * Send the set in force now.
 * @returns {Promise<void>} Resolves once it has been sent.
 */
async function saveNow() {
  const all = keyShortcutManager.overrides();
  const stored = isEmpty(all) ? null : all;
  if (!transport.keptByApp()) {
    await setMachinePref(SHORTCUTS_PREF, stored);
    return;
  }
  setDevicePref(SHORTCUTS_PREF, stored);
  try {
    await transport.post('save-shortcuts', { overrides: all });
    await reportNative();
  } catch {
    // The app missed it: this window keeps the change and its cache, and the
    // next change it saves carries this one too.
  }
}

/**
 * Have the desktop app let go of the keys it takes itself (⌘1–9, ⌃Tab, the
 * macOS menu's) while the shortcut editor records one, so pressing one of them
 * reaches the page instead of switching windows. The release puts the keys in
 * force back, whatever was recorded meanwhile. Does nothing outside a desktop
 * window that may change the shortcuts.
 * @returns {() => void} Releases the hold; calling it again does nothing.
 */
export function holdAppKeys() {
  if (!transport.keptByApp() || !shortcutsEditable()) return () => {};
  /** @type {Record<string, KeyBinding[]>} */
  const none = {};
  for (const id of Object.keys(keyShortcutManager.nativeBindings(isMac()))) none[id] = [];
  // The release waits for the hold, so the app never gets them out of order.
  const held = transport.post('native-shortcuts', { table: none }).catch(() => {});
  let released = false;
  return () => {
    if (released) return;
    released = true;
    void held.then(() => reportNative()).catch(() => {});
  };
}

/**
 * Hand the app the keys in force for the commands it applies itself (⌘1–9,
 * ⌃Tab, the macOS menu), so a key moved or freed here moves or is freed there.
 * Sent by a window on this computer's server once it has the app's set, and
 * after each change it saves; the windows told of a change by the app send
 * nothing, so one change is reported once.
 * @returns {Promise<void>} Resolves once it has been sent.
 */
async function reportNative() {
  if (!transport.keptByApp() || !shortcutsEditable()) return;
  await transport.post('native-shortcuts', { table: keyShortcutManager.nativeBindings(isMac()) });
}

/**
 * @param {ShortcutOverrides} all
 * @returns {boolean} True when neither family has a key of the user's.
 */
function isEmpty(all) {
  return Object.keys(all.mac).length === 0 && Object.keys(all.other).length === 0;
}

/**
 * Swap the transport, and forget that the store was started, so a test can
 * start it again on the stand-in. Pass nothing to put the real one back.
 * @param {ShortcutTransport} [stand] - The stand-in.
 * @returns {void}
 */
export function __setShortcutTransportForTests(stand) {
  stopStore?.();
  stopStore = null;
  transport = stand ?? nativeTransport;
}
