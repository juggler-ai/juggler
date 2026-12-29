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
 * live; its id is {@link deskId}. The server opens no desk for a root: the root
 * is the conversation, and its picture leaves out a root at rest. So the feed
 * opens a conversation's root desk the first time it hears anything of the
 * conversation, before that event, and closes it only with `conv.end`; every
 * listener sees the root's `desk.start`, and a sub-thread's desk always opens
 * under a root already open.
 *
 * **Joining.** The window has one feed (`listenToActivity`). A listener that
 * joins a feed already running is given a picture of its own: the feed reads
 * it while the others go on hearing live frames, then hands the newcomer that
 * picture as a silent reset, any desk the others have open besides, and the
 * frames heard since that the picture does not cover. The listeners already in
 * step hear no reset, so nothing they were about to hear is folded into a
 * picture and lost, and nothing they heard is heard again.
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
 * @property {number} [rev] - A live batch's place in the server's sequence, which a newcomer's picture may already cover.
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
 * @typedef {object} ActivityFeed
 * @property {() => void} stop - Stop listening.
 * @property {() => void} resync - Read the picture again: every listener is handed a reset.
 * @property {(deliver: (batches: FeedBatch[], rev: number) => void) => void} join - Read a picture for one
 *   newcomer without disturbing the live stream: `deliver` is handed, in one call, a silent reset and the
 *   batches heard since that it does not cover, and the rev the picture was taken at. From then on the
 *   newcomer hears `onBatch`, but for live batches that rev already covers (frames still on their way when
 *   the picture was read). Dropped, and never delivered, when the feed resyncs, is cut off or stops first:
 *   the reset after that reaches every listener.
 */

/**
 * @typedef {object} Join
 * @property {(batches: FeedBatch[], rev: number) => void} deliver - Where its catch-up goes.
 * @property {{ rev: number, batch: FeedBatch }[]} heard - Live batches handed on while its picture was read.
 */

/**
 * Listen to the project's activity until `stop` is called.
 * @param {ActivityFeedOptions} options - Where batches go, and the fakes a test passes.
 * @returns {ActivityFeed} The feed.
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
  /** @typedef {Map<string, Map<string, string|null>>} OpenDesks Open desks by conversation, in opening order, to the desk each opened under. */
  /** @type {OpenDesks} */
  const desks = new Map();
  /** @type {Set<Join>} Newcomers whose picture is being read. */
  const joins = new Set();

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
   * @param {OpenDesks} [tracked] - The desks to track: the feed's own, unless a newcomer's picture.
   * @returns {FeedEvent[]} The events.
   */
  const eventsOf = (deltas, timeOf, tracked = desks) => {
    /** @type {FeedEvent[]} */
    const out = [];
    for (const d of deltas) {
      const t = timeOf(d);
      if (d.e === 'conv.end') {
        const open = tracked.get(d.conv);
        tracked.delete(d.conv);
        for (const desk of [...(open?.keys() ?? [])].reverse()) out.push({ t, desk, e: 'desk.end', conv: d.conv });
        continue;
      }
      const found = translate(d, t);
      if (!found) continue;
      let open = tracked.get(d.conv);
      if (!open) tracked.set(d.conv, (open = new Map()));
      // The root is the conversation and gets no thread.start: anything heard
      // of the conversation opens it, first, for conv.end to close.
      if (!open.has(d.conv)) {
        open.set(d.conv, null);
        out.push({ t, desk: d.conv, e: 'desk.start', conv: d.conv, parent: null });
      }
      /** @type {FeedEvent} */
      const ev = { ...found, conv: d.conv };
      if (ev.e === 'desk.start') {
        if (ev.desk === d.conv) continue;
        open.set(ev.desk, ev.parent);
      } else if (ev.e === 'desk.end') {
        // The root closes only with its conversation.
        if (ev.desk === d.conv) continue;
        open.delete(ev.desk);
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
    /** @type {FeedBatch} */
    const batch = { reset: false, silent: !!frame.seed, events, rev: frame.rev };
    for (const j of joins) j.heard.push({ rev: frame.rev, batch });
    onBatch(batch);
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
   * A picture as the events of a silent reset: desks first, then the facts
   * about them oldest first, at local times no later than `local`.
   * @param {ActivityFrame} snap - The picture.
   * @param {number} local - The local time it is taken as of.
   * @param {OpenDesks} tracked - The desks it opens.
   * @returns {{ opened: FeedEvent[], facts: FeedEvent[] }} Its events.
   */
  const pictureOf = (snap, local, tracked) => {
    const serverNow = snap.now ?? Math.max(0, ...snap.events.map((d) => d.t));
    const events = eventsOf(snap.events, (d) => Math.min(local, local - (serverNow - d.t) / 1000), tracked);
    return {
      opened: events.filter((ev) => ev.e === 'desk.start'),
      facts: events.filter((ev) => ev.e !== 'desk.start').sort((a, b) => a.t - b.t),
    };
  };

  /**
   * Take up a read picture, then the frames kept past it.
   * @param {ActivityFrame} snap - The picture.
   */
  const took = (snap) => {
    const local = now();
    desks.clear();
    const { opened, facts } = pictureOf(snap, local, desks);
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

  /**
   * Hand a newcomer its picture and the batches heard since that it does not
   * cover. A desk the feed has open that the picture leaves out (a root at
   * rest) is opened for it too, so it knows every desk the others do. The
   * picture's times run up to the first of those batches, so time never runs
   * backwards for it.
   * @param {Join} j - The newcomer.
   * @param {ActivityFrame} snap - Its picture.
   */
  const joined = (j, snap) => {
    const since = j.heard.filter((h) => h.rev > snap.rev).map((h) => h.batch);
    const first = since.find((b) => b.events.length)?.events[0]?.t;
    const local = first ?? (Number.isFinite(lastT) ? lastT : now());
    /** @type {OpenDesks} */
    const tracked = new Map();
    const { opened, facts } = pictureOf(snap, local, tracked);
    /** @type {FeedEvent[]} */
    const also = [];
    for (const [conv, open] of desks) {
      for (const [desk, parent] of open) {
        if (!tracked.get(conv)?.has(desk)) also.push({ t: local, desk, e: 'desk.start', conv, parent });
      }
    }
    j.deliver([{ reset: true, silent: true, events: [...opened, ...also, ...facts] }, ...since], snap.rev);
  };

  /** @returns {Promise<ActivityFrame>} The project's standing activity, read from the server. */
  const read = () => (options.fetchSnapshot ?? (() => /** @type {Promise<ActivityFrame>} */ (api.getActivity())))();

  /** Read the picture again, keeping frames meanwhile. */
  const resync = () => {
    if (stopped) return;
    const mine = ++gen;
    syncing = true;
    cutOff = false;
    kept = [];
    // The reset this ends in reaches every listener, newcomers included.
    joins.clear();
    read().then((snap) => {
      if (stopped || mine !== gen) return;
      took(snap);
    }, (err) => {
      if (stopped || mine !== gen) return;
      console.warn('[Soundscapes] Could not read the activity picture:', err);
      schedule(() => { if (!stopped && mine === gen) resync(); }, RETRY_MS);
    });
  };

  /**
   * Read a picture for one newcomer while the stream goes on. While the
   * feed is itself reading one, or cut off, there is nothing to do: the reset
   * that ends that reaches every listener.
   * @param {(batches: FeedBatch[], rev: number) => void} deliver - Where its catch-up goes.
   */
  const join = (deliver) => {
    if (stopped || syncing || cutOff) return;
    /** @type {Join} */
    const j = { deliver, heard: [] };
    joins.add(j);
    read().then((snap) => {
      if (stopped || !joins.delete(j)) return;
      if (snap.epoch !== epoch) {
        // A picture from a restarted server: everyone reads it again.
        resync();
        return;
      }
      joined(j, snap);
    }, (err) => {
      if (stopped || !joins.delete(j)) return;
      console.warn('[Soundscapes] Could not read the activity picture:', err);
      // Read again for everyone rather than leave one listener out.
      schedule(() => { if (!stopped) resync(); }, RETRY_MS);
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
    joins.clear();
    onLost?.();
  });
  resync();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      joins.clear();
      unsubscribe();
      offClose();
    },
    resync,
    join,
  };
}

/**
 * @typedef {object} ActivityListener
 * @property {(batch: FeedBatch) => void} onBatch - Handed each batch.
 * @property {() => void} [onLost] - Told the connection went.
 * @property {boolean} [first] - Hears each batch before the listeners without it: the live soundscape,
 *   whose desks the alerts call on in the same batch.
 */

/**
 * @typedef {object} Member
 * @property {ActivityListener} listener - The listener.
 * @property {boolean} ready - Whether it has had its picture and hears live batches.
 * @property {number} from - The rev its picture covers: a live batch at or before it is not news to it.
 */

/**
 * @typedef {object} SharedFeed
 * @property {Pick<ActivityFeed, 'stop'|'resync'> & Partial<Pick<ActivityFeed, 'join'>>} feed - The one feed.
 * @property {Member[]} members - Who hears it, in the order they hear each batch.
 */

/** @type {SharedFeed|null} The window's one feed, while anyone listens. */
let shared = null;

/**
 * Listen to the project's activity on the window's one feed, which opens with
 * the first listener and closes with the last. A listener arriving at a feed
 * already open is read a picture of its own (`join`), so it starts from a reset
 * like the first one did, while the others hear the stream go on undisturbed.
 * Until then it hears nothing but a reset everyone is handed.
 * @param {ActivityListener} listener - Where batches go.
 * @param {(options: ActivityFeedOptions) => SharedFeed['feed']} [create] - Opens the feed; {@link createActivityFeed} unless a test fakes it.
 * @returns {() => void} Stops listening.
 */
export function listenToActivity(listener, create = createActivityFeed) {
  /** @type {Member} */
  const member = { listener, ready: false, from: -1 };
  /**
   * Hand one listener something, its fault its own: one that throws must not
   * keep a batch from the others.
   * @param {() => void} fn
   */
  const safely = (fn) => {
    try {
      fn();
    } catch (err) {
      reportFault('activity-listener', err);
    }
  };
  if (shared) {
    const { feed, members } = shared;
    if (listener.first) members.unshift(member);
    else members.push(member);
    if (feed.join) {
      feed.join((batches, rev) => {
        if (!members.includes(member) || member.ready) return;
        member.ready = true;
        member.from = rev;
        for (const batch of batches) safely(() => listener.onBatch(batch));
      });
    } else {
      feed.resync();
    }
  } else {
    /** @type {Member[]} */
    const members = [member];
    const feed = create({
      onBatch: (batch) => {
        for (const m of [...members]) {
          if (batch.reset) {
            m.ready = true;
            m.from = -1;
          } else if (!m.ready || (batch.rev !== undefined && batch.rev <= m.from)) {
            continue;
          }
          safely(() => m.listener.onBatch(batch));
        }
      },
      onLost: () => {
        for (const m of [...members]) safely(() => m.listener.onLost?.());
      },
    });
    shared = { feed, members };
  }
  const mine = shared;
  return () => {
    const at = mine.members.indexOf(member);
    if (at < 0) return;
    mine.members.splice(at, 1);
    if (mine.members.length > 0) return;
    mine.feed.stop();
    if (shared === mine) shared = null;
  };
}
