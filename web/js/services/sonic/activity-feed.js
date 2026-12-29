//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The viewer's end of the activity topic: the project's agents as a stream of
 * desk openings and closings and facts for the activity model, in local
 * seconds.
 *
 * The server numbers its batches (`rev`, within an `epoch` that changes when
 * it restarts) and keeps a standing picture, `GET /api/activity`. The feed
 * subscribes first and reads that picture second, keeping the frames that
 * arrive in between, so nothing falls in the gap: the picture comes as a silent
 * reset, then every kept frame past its rev. A frame out of sequence (a rev
 * skipped, a new epoch) or a new connection means something was missed, and
 * the picture is read again. While the connection is down nothing is applied
 * and the owner is told, so it can let stale work fade rather than call it
 * stuck.
 *
 * Times: the picture says how long ago each fact was by the server's clock,
 * and keeps those ages; a live batch is stamped on arrival, its events keeping
 * their spacing. Time never runs backwards, as the model needs.
 *
 * A desk is a conversation (its root thread) or a sub-thread while its run is
 * live; its id is {@link deskId}.
 * @module services/sonic/activity-feed
 */

import { toolCategory } from './tool-categories.js';
import { subscribe as subscribeTopic } from '../topics.js';
import api from '../api.js';
import wsService from '../websocket.js';
import { reportFault } from '../../utils/fault-report.js';

/**
 * @typedef {(import('./activity-model.js').ActivityEvent
 *   | { t: number, desk: string, e: 'desk.start', conv: string, parent: string|null }
 *   | { t: number, desk: string, e: 'desk.end' }) & { conv?: string }} FeedEvent
 * One fact for the activity model, or a desk opening or closing, at local
 * seconds `t`. The feed names each one's conversation, `conv`; the root desk is
 * the one whose id is the conversation's.
 */

/**
 * @typedef {object} FeedBatch
 * @property {boolean} reset - A whole new picture: forget every desk, then take these up.
 * @property {boolean} silent - Take these up without playing them (a reset or a seed).
 * @property {FeedEvent[]} events - In time order.
 */

/**
 * @typedef {import('../../protocol/server-wire-types.gen.js').ActivityEvent} ActivityFrame
 * @typedef {import('../../protocol/server-wire-types.gen.js').ActivityDelta} ActivityDelta
 */

/**
 * @typedef {object} ActivityFeedOptions
 * @property {(batch: FeedBatch) => void} onBatch - Handed each batch.
 * @property {() => void} [onLost] - Told the connection went; a reset follows when it is back.
 * @property {(topic: string, key: string, listener: (event: unknown) => void, options: { onResync?: () => void }) => () => void} [subscribe] - The topic subscription; `services/topics` unless a test fakes it.
 * @property {() => Promise<ActivityFrame>} [fetchSnapshot] - Reads the project's standing activity.
 * @property {(fn: () => void) => () => void} [onClose] - Hears the connection close.
 * @property {() => number} [now] - Local monotonic seconds.
 * @property {(fn: () => void, ms: number) => void} [schedule] - Runs a retry later.
 */

/** How long after a failed read of the picture it is tried again. */
const RETRY_MS = 3000;

/** @type {Readonly<Record<string, string>>} The server's phases the model has no state for. */
const PHASE_AS = Object.freeze({ tools: 'preparing' });

/**
 * @param {string} conv - The conversation.
 * @param {string} [thread] - The thread within it; '' or omitted for the root.
 * @returns {string} The desk id.
 */
export function deskId(conv, thread) {
  return thread ? `${conv}/${thread}` : conv;
}

/**
 * One wire delta as feed events; none for what the model does not hear.
 * `conv.end` is the feed's own to expand, as only it knows the desks.
 * @param {ActivityDelta} d - The delta.
 * @param {number} t - Its local time.
 * @returns {FeedEvent|null} The event.
 */
function translate(d, t) {
  const desk = deskId(d.conv, d.thread);
  switch (d.e) {
    case 'thread.start':
      return { t, desk, e: 'desk.start', conv: d.conv, parent: d.thread ? deskId(d.conv, d.parent) : null };
    case 'thread.end':
      return { t, desk, e: 'desk.end' };
    case 'phase': {
      const v = /** @type {'preparing'|'thinking'|'streaming'|'compacting'|'idle'} */ (PHASE_AS[d.v ?? ''] ?? d.v);
      return { t, desk, e: 'phase', v, ...(d.tps !== undefined ? { tps: d.tps } : {}) };
    }
    case 'flow':
      return { t, desk, e: 'flow', tps: d.tps ?? 0 };
    case 'retry':
      return { t, desk, e: 'retry', ...(d.backoff !== undefined ? { backoff: d.backoff } : {}) };
    case 'tool.start':
      return { t, desk, e: 'tool.start', id: d.id ?? '', cat: toolCategory(d.tool), ...(d.sig ? { sig: d.sig } : {}) };
    case 'tool.end':
      return { t, desk, e: 'tool.end', id: d.id ?? '', ok: !d.fail && !d.cancelled, ...(d.cancelled ? { cancelled: true } : {}) };
    case 'waiting':
      return { t, desk, e: 'waiting', id: d.id ?? '', kind: d.kind === 'approval' ? 'approval' : 'question' };
    case 'waiting.clear':
      return { t, desk, e: 'waiting.clear', id: d.id ?? '' };
    case 'turn': {
      const result = d.result === 'failed' || d.result === 'cancelled' ? d.result : 'done';
      return { t, desk, e: 'turn', result };
    }
    default:
      return null;
  }
}

/**
 * Listen to the project's activity until `stop` is called.
 * @param {ActivityFeedOptions} options - Where batches go, and the fakes a test passes.
 * @returns {{ stop: () => void, resync: () => void }} The feed, which `resync` has read the picture again.
 */
export function createActivityFeed(options) {
  const {
    onBatch,
    onLost,
    now = () => performance.now() / 1000,
    schedule = (fn, ms) => { setTimeout(fn, ms); },
  } = options;
  /** The picture's read in flight; a later read makes earlier ones stale. */
  let gen = 0;
  /** Whether frames are being kept until the picture is read. */
  let syncing = true;
  /** Whether the connection is down. */
  let cutOff = false;
  let stopped = false;
  let epoch = '';
  let rev = -1;
  /** The latest local time handed out. */
  let lastT = -Infinity;
  /** @type {ActivityFrame[]} */
  let kept = [];
  /** @type {Map<string, Set<string>>} Open desks by conversation, in opening order. */
  const desks = new Map();

  /**
   * @param {number} t - A local time.
   * @returns {number} It, or the latest handed out if that is later.
   */
  const forward = (t) => {
    lastT = Math.max(lastT, t);
    return lastT;
  };

  /**
   * Turn deltas into events at the given local times, tracking desks.
   * @param {ActivityDelta[]} deltas - The deltas.
   * @param {(d: ActivityDelta) => number} timeOf - Each one's local time.
   * @returns {FeedEvent[]} The events.
   */
  const eventsOf = (deltas, timeOf) => {
    /** @type {FeedEvent[]} */
    const out = [];
    for (const d of deltas) {
      const t = timeOf(d);
      if (d.e === 'conv.end') {
        const open = desks.get(d.conv);
        desks.delete(d.conv);
        for (const desk of [...(open ?? [])].reverse()) out.push({ t, desk, e: 'desk.end', conv: d.conv });
        continue;
      }
      const found = translate(d, t);
      if (!found) continue;
      /** @type {FeedEvent} */
      const ev = { ...found, conv: d.conv };
      let open = desks.get(d.conv);
      if (!open) desks.set(d.conv, (open = new Set()));
      // The root is the conversation: it gets no thread.start, so anything
      // heard of the conversation opens it, for conv.end to close.
      if (!d.thread) open.add(d.conv);
      if (ev.e === 'desk.start') {
        open.add(ev.desk);
      } else if (ev.e === 'desk.end') {
        desks.get(d.conv)?.delete(ev.desk);
      }
      out.push(ev);
    }
    return out;
  };

  /**
   * Hand on one live frame in sequence.
   * @param {ActivityFrame} frame - The frame.
   */
  const live = (frame) => {
    const local = now();
    const anchor = Math.max(...frame.events.map((d) => d.t));
    const events = eventsOf(frame.events, (d) => forward(local - (anchor - d.t) / 1000));
    rev = frame.rev;
    onBatch({ reset: false, silent: !!frame.seed, events });
  };

  /**
   * Take a frame from the topic.
   * @param {ActivityFrame} frame - The frame.
   */
  const heard = (frame) => {
    if (stopped || cutOff) return;
    if (syncing) {
      kept.push(frame);
      return;
    }
    if (frame.epoch === epoch && frame.rev <= rev) return;
    if (frame.epoch !== epoch || frame.rev !== rev + 1) {
      resync();
      return;
    }
    live(frame);
  };

  /**
   * Take up a read picture, then the frames kept past it.
   * @param {ActivityFrame} snap - The picture.
   */
  const took = (snap) => {
    const local = now();
    const serverNow = snap.now ?? Math.max(0, ...snap.events.map((d) => d.t));
    desks.clear();
    const events = eventsOf(snap.events, (d) => Math.min(local, local - (serverNow - d.t) / 1000));
    // Desks first, then the facts about them oldest first.
    const opened = events.filter((ev) => ev.e === 'desk.start');
    const facts = events.filter((ev) => ev.e !== 'desk.start').sort((a, b) => a.t - b.t);
    for (const ev of facts) forward(ev.t);
    forward(local);
    epoch = snap.epoch;
    rev = snap.rev;
    syncing = false;
    onBatch({ reset: true, silent: true, events: [...opened, ...facts] });
    const pending = kept;
    kept = [];
    for (const frame of pending) {
      if (stopped || syncing) return;
      heard(frame);
    }
  };

  /** Read the picture again, keeping frames meanwhile. */
  const resync = () => {
    if (stopped) return;
    const mine = ++gen;
    syncing = true;
    cutOff = false;
    kept = [];
    const read = options.fetchSnapshot ?? (() => /** @type {Promise<ActivityFrame>} */ (api.getActivity()));
    read().then((snap) => {
      if (stopped || mine !== gen) return;
      took(snap);
    }, (err) => {
      if (stopped || mine !== gen) return;
      console.warn('[Soundscapes] Could not read the activity picture:', err);
      schedule(() => { if (!stopped && mine === gen) resync(); }, RETRY_MS);
    });
  };

  const subscribe = options.subscribe ?? subscribeTopic;
  const unsubscribe = subscribe('activity', '', (event) => heard(/** @type {ActivityFrame} */ (event)), { onResync: resync });
  const closeFn = options.onClose ?? ((fn) => wsService.on('close', fn));
  const offClose = closeFn(() => {
    if (stopped || cutOff) return;
    cutOff = true;
    gen++;
    kept = [];
    onLost?.();
  });
  resync();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      offClose();
    },
    resync,
  };
}

/**
 * @typedef {object} ActivityListener
 * @property {(batch: FeedBatch) => void} onBatch - Handed each batch.
 * @property {() => void} [onLost] - Told the connection went.
 */

/**
 * @typedef {object} SharedFeed
 * @property {{ stop: () => void, resync: () => void }} feed - The one feed.
 * @property {Set<ActivityListener>} listeners - Who hears it.
 */

/** @type {SharedFeed|null} The window's one feed, while anyone listens. */
let shared = null;

/**
 * Listen to the project's activity on the window's one feed, which opens with
 * the first listener and closes with the last. A listener arriving at a feed
 * already open has the picture read again, so it starts from a reset like the
 * first one did; the others take that reset up as they take up any.
 * @param {ActivityListener} listener - Where batches go.
 * @param {(options: ActivityFeedOptions) => { stop: () => void, resync: () => void }} [create] - Opens the feed; {@link createActivityFeed} unless a test fakes it.
 * @returns {() => void} Stops listening.
 */
export function listenToActivity(listener, create = createActivityFeed) {
  if (shared) {
    shared.listeners.add(listener);
    shared.feed.resync();
  } else {
    /** @type {Set<ActivityListener>} */
    const listeners = new Set([listener]);
    // Each listener's fault is its own: one that throws must not keep a batch
    // from the others.
    /** @param {(l: ActivityListener) => void} fn */
    const each = (fn) => {
      for (const l of [...listeners]) {
        try {
          fn(l);
        } catch (err) {
          reportFault('activity-listener', err);
        }
      }
    };
    const feed = create({
      onBatch: (batch) => each((l) => l.onBatch(batch)),
      onLost: () => each((l) => l.onLost?.()),
    });
    shared = { feed, listeners };
  }
  const mine = shared;
  return () => {
    if (!mine.listeners.delete(listener) || mine.listeners.size > 0) return;
    mine.feed.stop();
    if (shared === mine) shared = null;
  };
}
