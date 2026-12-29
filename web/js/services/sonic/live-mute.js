//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Muting the live soundscape in every window of a project while the Soundscape
 * Lab plays, so what you audition is not heard over your real agents.
 *
 * The window that mutes holds the Web Lock {@link MUTE_LOCK} for as long as
 * the mute stands, and says so on a channel. Every other window that hears it
 * counts itself muted and queues for the same lock; being granted it means
 * nobody holds it any more, so it lets go at once and counts itself unmuted.
 * A lock goes with the page that holds it, so **a mute never outlives its
 * window**, however that window ends, and no timer decides it. A window opened
 * while a mute stands asks on the channel, and the holder answers.
 *
 * **The user's sound choice wins.** Choosing a sound mode or a soundscape (the
 * bell, Settings) calls {@link LiveMute.requestRelease}: the holder, in this
 * window or another, is told on the channel and lets the mute go — the lab
 * stops ({@link LiveMute.onReleaseRequested}) — so live sound is back at once.
 *
 * Locks are Web Locks, or the BroadcastChannel stand-in where a page has none
 * (`channel-locks.js`), as the sound owner uses. With neither, only this window
 * is muted.
 * @module services/sonic/live-mute
 */

import { createChannelLocks } from './channel-locks.js';
import { reportFault } from '../../utils/fault-report.js';

/** The lock a window holds while it mutes the live soundscape everywhere. */
const MUTE_LOCK = 'juggler-soundscape-mute';

/**
 * @typedef {object} MuteChannel
 * @property {(message: {t: 'muted'|'ask'|'release'}) => void} post - Tells the other windows.
 * @property {(fn: (message: unknown) => void) => void} listen - Hears them.
 */

/**
 * @typedef {object} LiveMuteDeps
 * @property {import('./sound-owner.js').LockManagerLike|null} locks - Web Locks, or a stand-in; null with neither.
 * @property {MuteChannel|null} channel - The other windows of the project; null with none.
 * @property {(source: string, error: unknown) => void} report - Reports a fault.
 */

/**
 * @typedef {object} LiveMute
 * @property {boolean} muted - Whether the live soundscape is muted here: this window or another holds the mute.
 * @property {boolean} holding - Whether this window holds it.
 * @property {() => void} hold - Mute the live soundscape in every window, until {@link LiveMute.release}.
 * @property {() => void} release - Let this window's mute go.
 * @property {() => void} requestRelease - Ask whoever holds the mute, here or in another window, to let it go: a sound choice the user makes wins over the lab.
 * @property {(fn: () => void) => () => void} onReleaseRequested - Hears a release asked for while this window holds the mute (the lab stops); returns its stop.
 * @property {(fn: () => void) => () => void} onChange - Hears {@link LiveMute.muted} change; returns its stop.
 */

/** @returns {LiveMuteDeps} The browser's own. */
function browserDeps() {
  /** @type {MuteChannel|null} */
  let channel = null;
  if (typeof BroadcastChannel === 'function') {
    const bc = new BroadcastChannel(MUTE_LOCK);
    channel = {
      post: (message) => { bc.postMessage(message); },
      listen: (fn) => { bc.onmessage = (event) => { fn(event.data); }; },
    };
  }
  /** @type {import('./sound-owner.js').LockManagerLike|null} */
  let locks = null;
  if (typeof navigator !== 'undefined' && navigator.locks) locks = navigator.locks;
  else if (channel) locks = createChannelLocks();
  return { locks, channel, report: (source, error) => reportFault(source, error) };
}

/**
 * @param {Partial<LiveMuteDeps>} [deps] - Overrides of the browser's own, for tests.
 * @returns {LiveMute} This window's view of the mute.
 */
export function createLiveMute(deps = {}) {
  const d = { ...browserDeps(), ...deps };
  /** @type {(() => void)|null} Lets this window's lock go. */
  let letGo = null;
  /** Whether this window wants the mute (it may still be queued for the lock). */
  let wanted = false;
  let heldHere = false;
  /** Whether another window holds it, as far as this one knows. */
  let heldElsewhere = false;
  /** Whether this window is queued to learn that the other window let go. */
  let watching = false;
  /** @type {AbortController|null} */
  let asking = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Set<() => void>} What lets this window's mute go when a release is asked for. */
  const obeyers = new Set();
  let was = false;

  const isMuted = () => wanted || heldHere || heldElsewhere;

  const changed = () => {
    const now = isMuted();
    if (now === was) return;
    was = now;
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (err) {
        d.report('live-mute', err);
      }
    }
  };

  /** Queue for the lock; being granted it means the window that held it let go. */
  const watch = () => {
    if (watching || !d.locks) return;
    watching = true;
    const settle = () => {
      watching = false;
      heldElsewhere = false;
      changed();
    };
    d.locks.request(MUTE_LOCK, {}, () => undefined).then(settle, settle);
  };

  /**
   * A release was asked for, here or by another window: whatever holds this
   * window's mute (the lab) is told, and lets it go; with nothing listening,
   * the mute is let go here.
   */
  const obey = () => {
    if (!wanted) return;
    for (const fn of [...obeyers]) {
      try {
        fn();
      } catch (err) {
        d.report('live-mute', err);
      }
    }
    if (wanted) lm.release();
  };

  d.channel?.listen((message) => {
    const t = /** @type {{t?: unknown}|null} */ (message)?.t;
    if (t === 'release') obey();
    else if (t === 'ask' && heldHere) d.channel?.post({ t: 'muted' });
    else if (t === 'muted' && !heldHere) {
      heldElsewhere = true;
      changed();
      watch();
    }
  });
  d.channel?.post({ t: 'ask' });

  /** @type {LiveMute} */
  const lm = {
    get muted() {
      return isMuted();
    },
    get holding() {
      return wanted;
    },
    hold() {
      if (wanted) return;
      wanted = true;
      changed();
      if (!d.locks) return;
      const abort = new AbortController();
      asking = abort;
      d.locks.request(MUTE_LOCK, { signal: abort.signal }, () => {
        if (!wanted || asking !== abort) return undefined;
        heldHere = true;
        d.channel?.post({ t: 'muted' });
        return new Promise((resolve) => {
          letGo = () => resolve(undefined);
        });
      }).catch(() => {}).finally(() => {
        if (asking === abort) asking = null;
        heldHere = false;
        changed();
      });
    },
    release() {
      if (!wanted) return;
      wanted = false;
      asking?.abort();
      asking = null;
      letGo?.();
      letGo = null;
      changed();
    },
    requestRelease() {
      obey();
      d.channel?.post({ t: 'release' });
    },
    onReleaseRequested(fn) {
      obeyers.add(fn);
      return () => { obeyers.delete(fn); };
    },
    onChange(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
  return lm;
}

/** @type {LiveMute|null} */
let windowMute = null;

/**
 * This window's view of the mute, made the first time anything asks: the live
 * soundscape, the bell and the lab share it.
 * @returns {LiveMute} The mute.
 */
export function liveMute() {
  windowMute ??= createLiveMute();
  return windowMute;
}
