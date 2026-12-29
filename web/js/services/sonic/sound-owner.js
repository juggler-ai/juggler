//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Which window of a project is heard. Every window of a project hears the same
 * activity feed, so every one would chime for the same alert, and every one
 * would play the same soundscape room; one window, the sound owner, does both.
 *
 * Every window that wants sound (the sound mode is not off) asks for the Web
 * Lock {@link SOUND_OWNER_LOCK}; the lock's scope is the origin, which is one
 * project's server. The window that takes focus steals it, so the sound follows
 * the window in front; the window that loses it queues again, so closing the
 * owner hands the sound to another window. A page without Web Locks (one
 * served over plain HTTP from another machine is not a secure context) shares
 * the lock over a BroadcastChannel instead (`channel-locks.js`).
 *
 * With neither there is no way to agree on an owner. Then every window chimes,
 * since a missed alert is worse than a doubled one, and no window plays
 * a soundscape, since a room played by every window at once is noise: see
 * {@link SoundOwner.chimes}.
 *
 * What is seen is not owned: every window flags its tabs, badges its title and
 * bounces its Dock icon for itself (utils/attention-manager.js).
 * @module services/sonic/sound-owner
 */

import { ATTENTION_PREFS_EVENT, getSoundMode } from '../../utils/attention-prefs.js';
import { createChannelLocks } from './channel-locks.js';
import { reportFault } from '../../utils/fault-report.js';

/** The Web Lock one window of a project holds while it is the one heard. */
const SOUND_OWNER_LOCK = 'juggler-sound-owner';

/**
 * @typedef {object} LockManagerLike
 * @property {(name: string, options: { steal?: boolean, signal?: AbortSignal }, callback: (lock: unknown) => unknown) => Promise<unknown>} request - As `navigator.locks.request`.
 */

/**
 * @typedef {object} SoundOwnerDeps
 * @property {() => boolean} wanted - Whether this window wants sound at all.
 * @property {(fn: () => void) => () => void} onPrefs - Hears the prefs change.
 * @property {LockManagerLike|null} locks - Web Locks, or a stand-in; null with no way to agree on an owner.
 * @property {() => boolean} hasFocus - Whether this window has focus.
 * @property {(fn: () => void) => () => void} onFocus - Hears this window take focus.
 * @property {(source: string, error: unknown) => void} report - Reports a fault.
 */

/**
 * @typedef {object} SoundOwner
 * @property {boolean} isOwner - Whether this window holds the lock.
 * @property {boolean} chimes - Whether this window's alerts are heard: it holds the lock, or nothing can hold one.
 * @property {(fn: () => void) => () => void} onChange - Hears {@link SoundOwner.isOwner} change; returns its stop.
 * @property {() => void} stop - Let the lock go and stop asking.
 */

/**
 * @param {string} type - A window event.
 * @returns {(fn: () => void) => () => void} A subscription to it.
 */
const onWindow = (type) => (fn) => {
  window.addEventListener(type, fn);
  return () => window.removeEventListener(type, fn);
};

/**
 * Web Locks, or a stand-in over a BroadcastChannel where the page has none.
 * @returns {LockManagerLike|null} The locks, or null with neither.
 */
function webLocks() {
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks;
  return typeof BroadcastChannel === 'function' ? createChannelLocks() : null;
}

/** @returns {SoundOwnerDeps} The browser's own. */
function browserDeps() {
  return {
    wanted: () => getSoundMode() !== 'off',
    onPrefs: onWindow(ATTENTION_PREFS_EVENT),
    locks: webLocks(),
    hasFocus: () => document.hasFocus(),
    onFocus: onWindow('focus'),
    report: (source, error) => reportFault(source, error),
  };
}

/**
 * Hold the project's sound for this window while it wants sound and no window
 * in front has taken it.
 * @param {Partial<SoundOwnerDeps>} [deps] - Overrides of the browser's own, for tests.
 * @returns {SoundOwner} The owner.
 */
export function createSoundOwner(deps = {}) {
  /** @type {SoundOwnerDeps} */
  const d = { ...browserDeps(), ...deps };
  let stopped = false;
  let seq = 0;
  /** @type {{ id: number, release: () => void }|null} The lock this window holds. */
  let owner = null;
  /** @type {{ id: number, abort: AbortController }|null} The request waiting in the lock's queue. */
  let pending = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();

  const wanting = () => !stopped && !!d.locks && d.wanted();

  const changed = () => {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (err) {
        d.report('sound-owner', err);
      }
    }
  };

  /**
   * Ask for the lock.
   * @param {boolean} steal - Take it from whoever holds it.
   */
  const request = (steal) => {
    const locks = d.locks;
    if (!locks) return;
    const id = ++seq;
    const abort = new AbortController();
    if (!steal) pending = { id, abort };
    /** Whatever ended this request: if it held the lock, it was taken away. */
    const settled = () => {
      if (pending?.id === id) pending = null;
      if (owner?.id !== id) return;
      owner = null;
      changed();
      queue();
    };
    locks.request(SOUND_OWNER_LOCK, steal ? { steal: true } : { signal: abort.signal }, () => {
      if (pending?.id === id) pending = null;
      if (!wanting() || owner) return undefined;
      return new Promise((resolve) => {
        owner = { id, release: () => resolve(undefined) };
        changed();
      });
    }).then(settled, settled);
  };

  /** Wait in the lock's queue, unless this window holds it or already waits. */
  const queue = () => {
    if (wanting() && !owner && !pending) request(false);
  };

  /** Take the lock now, unless this window holds it. */
  const steal = () => {
    if (wanting() && !owner) request(true);
  };

  /** Give up the lock and any place in its queue. */
  const letGo = () => {
    pending?.abort.abort();
    pending = null;
    const held = owner;
    owner = null;
    if (!held) return;
    held.release();
    changed();
  };

  /** Act on the prefs as they stand. */
  const sync = () => {
    if (!wanting()) letGo();
    else if (!owner) {
      if (d.hasFocus()) steal();
      else queue();
    }
  };

  const offPrefs = d.onPrefs(sync);
  const offFocus = d.onFocus(steal);
  sync();

  return {
    get isOwner() {
      return owner !== null;
    },
    get chimes() {
      return owner !== null || !d.locks;
    },
    onChange(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      offPrefs();
      offFocus();
      letGo();
      listeners.clear();
    },
  };
}

/** @type {SoundOwner|null} */
let windowOwner = null;

/**
 * This window's sound owner, which asks for the project's sound from the first
 * time anything here needs to know.
 * @returns {SoundOwner} The owner.
 */
export function soundOwner() {
  windowOwner ??= createSoundOwner();
  return windowOwner;
}
