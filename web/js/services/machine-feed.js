//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What a project's page knows of the machine's other sessions: the machine
 * server's events stream, which this page's own session follows and passes on
 * over the page's socket as the machine topic (server/machine_topic.go), so
 * the page needs no credential but its own and holds no request open — every
 * window reaches every project through the machine server's one host, and a
 * request held for the page's life holds one of the few connections the
 * browser makes to it.
 *
 * It tells this project's session from the others by its link — the page's
 * base path, /p/<key>, with its trailing slash — and lists what needs the
 * user across all of them, oldest wait first (needsAcross). The session
 * switcher, ⇧⌘J and ⌘1–9 read it.
 *
 * The feed is available while it has a snapshot, the session says its stream
 * is up, and the page's socket is open. A session with no machine server
 * sends nothing, so the feed is never available there.
 * @module services/machine-feed
 */

import { basePath } from '../utils/api-url.js';
import { asRecents, asSnapshot } from './sessions-feed.js';
import { subscribe as subscribeTopic } from './topics.js';
import wsService from './websocket.js';
import { needsAcross } from '../utils/session-attention.js';

/**
 * @typedef {import('./sessions-feed.js').Session} Session
 * @typedef {import('./sessions-feed.js').Snapshot} Snapshot
 * @typedef {import('./sessions-feed.js').Recents} Recents
 * @typedef {import('../utils/session-attention.js').Need} Need
 * @typedef {import('../protocol/server-wire-types.gen.js').MachineEvent} MachineEvent
 * @typedef {object} MachineFeed
 * @property {() => void} start - Starts following the topic; a second start does nothing.
 * @property {() => void} stop - Stops following it.
 * @property {(fn: () => void) => () => void} subscribe - Hears every change; returns the unsubscribe.
 * @property {boolean} available - Whether the feed has a snapshot and its stream is up.
 * @property {Session[]} sessions - Every session, in the machine's order.
 * @property {Session|null} self - This project's session, if the machine lists it.
 * @property {Session[]} others - Every other session, in the machine's order.
 * @property {Need[]} needs - What needs the user, across every session.
 * @property {Recents} recents - The machine's recent projects.
 * @property {string} installedBuild - The build installed in the machine
 *   server's place, which it opens no session from until it is relaunched; ''
 *   while it is the server's own.
 */

/** The machine topic's name, as the server names it. */
const MACHINE_TOPIC = 'machine';

/**
 * The path this page reached the machine server under: its base path without
 * the project's /p/<key>, '' for none. It is the machine topic's key, as the
 * project links the session is sent are addressed under it.
 * @param {string} base - The page's base path (api-url.js basePath).
 * @returns {string} The machine server's path.
 */
function machineBase(base) {
  const at = base.lastIndexOf('/p/');
  return at >= 0 ? base.slice(0, at) : '';
}

/**
 * Follow the machine's sessions as this page's session passes them on.
 * @param {object} [options]
 * @param {string} [options.link] - This project's link, /p/<key>/; the page's
 *   base path by default.
 * @param {string} [options.key] - The machine topic's key; the page's
 *   machineBase by default.
 * @param {(topic: string, key: string, listener: (event: unknown) => void) => () => void} [options.subscribe] -
 *   Subscribes to a topic's key; topics.js's by default.
 * @param {(onLost: () => void) => () => void} [options.onConnectionLost] -
 *   Calls onLost whenever the page's socket closes; returns the unsubscribe.
 * @returns {MachineFeed} The feed.
 */
export function createMachineFeed({
  link = `${basePath()}/`,
  key = machineBase(basePath()),
  subscribe = subscribeTopic,
  onConnectionLost = (onLost) => wsService.on('close', onLost),
} = {}) {
  /** @type {Snapshot|null} */
  let snapshot = null;
  let up = false;
  /** @type {(() => void)[]|null} */
  let following = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();

  const notify = () => {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (err) {
        console.error('[machine-feed] a listener failed:', err);
      }
    }
  };

  /** Mark the feed down, telling listeners if it was up. */
  const down = () => {
    if (!up) return;
    up = false;
    notify();
  };

  /**
   * Take one event of the machine topic.
   * @param {unknown} raw - The event, as the session sent it.
   */
  const onEvent = (raw) => {
    const event = /** @type {MachineEvent} */ (raw);
    if (event?.type === 'machine-snapshot') {
      snapshot = asSnapshot(event.snapshot);
      up = true;
      notify();
    } else if (event?.type === 'machine-down') {
      down();
    }
  };

  const others = () => (snapshot?.sessions || []).filter((s) => s.link !== link);

  return {
    start() {
      if (following) return;
      // A new connection is sent the latest snapshot as it subscribes again
      // (topics.js), so the feed is down only from a close until then.
      following = [subscribe(MACHINE_TOPIC, key, onEvent), onConnectionLost(down)];
    },
    stop() {
      for (const end of following || []) end();
      following = null;
      down();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    get available() {
      return up && snapshot !== null;
    },
    get sessions() {
      return snapshot?.sessions || [];
    },
    get self() {
      return snapshot?.sessions.find((s) => s.link === link) ?? null;
    },
    get others() {
      return others();
    },
    get needs() {
      return needsAcross(snapshot?.sessions || []);
    },
    get recents() {
      return snapshot?.recents ?? asRecents(null);
    },
    get installedBuild() {
      return snapshot?.installedBuild || '';
    },
  };
}

/** @type {MachineFeed|null} */
let shared = null;

/**
 * The page's one feed, started on first ask.
 * @returns {MachineFeed} The feed.
 */
export function machineFeed() {
  if (!shared) {
    shared = createMachineFeed();
    shared.start();
  }
  return shared;
}
