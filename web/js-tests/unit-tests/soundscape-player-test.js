//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Live ambient-sound service tests. What goes wrong here is heard, not seen,
 * and only on a machine with speakers: a late join that replays the last ten
 * minutes as cues, two windows of a project playing the same room or the same chime at once, a
 * rebuilt context left silent, a soundscape switch that leaves the old soundscape ringing,
 * a dropped connection read as every desk stalling. The feed, the locks, the
 * context and the room are fakes, except in the last case, where a real room
 * switches a faulting soundscape off. That the chime still plays past such a soundscape is
 * `unit:sonic-room`'s to prove; it never goes through the room.
 * @module unit-tests/soundscape-player-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape from '../../sdk/soundscape.js';
import { createSoundscapePlayer } from '../../js/services/sonic/soundscape-player.js';
import { createRoom } from '../../js/services/sonic/room.js';
import { createChannelLocks } from '../../js/services/sonic/channel-locks.js';
import { createSoundOwner } from '../../js/services/sonic/sound-owner.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/** @typedef {import('../../js/services/sonic/activity-feed.js').FeedEvent} FeedEvent */
/** @typedef {import('../../js/services/sonic/activity-feed.js').FeedBatch} FeedBatch */
/** @typedef {import('../../js/services/sonic/activity-feed.js').ActivityFeedOptions} FeedOptions */
/** @typedef {{ fn: string, args: any[] }} RoomCall */
/** @typedef {{ opts: import('../../js/services/sonic/room.js').RoomOptions, calls: RoomCall[] }} FakeRoom */

/**
 * In-memory Web Locks for one lock name: a holder, a queue, `steal` and
 * `signal`, granted a microtask later as the browser does.
 * @returns {import('../../js/services/sonic/sound-owner.js').LockManagerLike & { readonly held: boolean }} The locks.
 */
function fakeLocks() {
  /** @typedef {{ cb: (lock: unknown) => unknown, resolve: (v: unknown) => void, reject: (e: unknown) => void }} Req */
  /** @type {Req|null} */
  let holder = null;
  /** @type {Req[]} */
  const queue = [];
  /** @param {Req} req */
  const grant = (req) => {
    holder = req;
    /** @param {(r: Req) => void} settle */
    const done = (settle) => {
      if (holder === req) {
        holder = null;
        const next = queue.shift();
        if (next) grant(next);
      }
      settle(req);
    };
    void Promise.resolve().then(() => req.cb({ name: 'juggler-sound-owner' })).then(
      (v) => done((r) => r.resolve(v)),
      (e) => done((r) => r.reject(e)),
    );
  };
  return {
    request(_name, options, cb) {
      return new Promise((resolve, reject) => {
        /** @type {Req} */
        const req = { cb, resolve, reject };
        if (options.steal) {
          const old = holder;
          holder = null;
          old?.reject(new DOMException('The lock was stolen', 'AbortError'));
          grant(req);
        } else if (!holder) {
          grant(req);
        } else {
          queue.push(req);
          options.signal?.addEventListener('abort', () => {
            const i = queue.indexOf(req);
            if (i < 0) return;
            queue.splice(i, 1);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }
      });
    },
    get held() {
      return holder !== null;
    },
  };
}

/**
 * The BroadcastChannels of one device's windows: a message reaches every other
 * open channel of its name a microtask later, as a copy. Each window's locks
 * can `unload()`, which is its page going without stopping anything.
 * @returns {{ locks: () => import('../../js/services/sonic/sound-owner.js').LockManagerLike & { unload: () => void } }} The bus.
 */
function fakeBus() {
  /** @typedef {{ name: string, win: number, heard: ((data: unknown) => void)|null, listen: (fn: (data: unknown) => void) => void, postMessage: (message: unknown) => void }} Channel */
  /** @type {Channel[]} */
  const channels = [];
  /** @type {Set<number>} */
  const gone = new Set();
  let windows = 0;
  let clock = 1000;
  return {
    locks() {
      const win = ++windows;
      /** @type {() => void} */
      let onUnload = () => {};
      const locks = createChannelLocks({
        id: `w${win}`,
        now: () => ++clock,
        open: (name) => {
          /** @type {Channel} */
          const ch = {
            name,
            win,
            heard: null,
            listen(fn) { ch.heard = fn; },
            postMessage(message) {
              if (gone.has(win)) return;
              const data = JSON.parse(JSON.stringify(message));
              for (const other of channels) {
                if (other.name !== name || other === ch) continue;
                void Promise.resolve().then(() => { if (!gone.has(other.win)) other.heard?.(data); });
              }
            },
          };
          channels.push(ch);
          return ch;
        },
        onUnload: (fn) => { onUnload = fn; },
      });
      return Object.assign(locks, {
        unload() {
          onUnload();
          gone.add(win);
        },
      });
    },
  };
}

/** Let messages between windows, and the grants they lead to, run out. */
async function settleBus() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** A soundscape that plays nothing; the rooms here are fakes. */
class QuietSoundscape extends Soundscape {
  static MANIFEST = { id: 'quiet', name: 'Quiet', version: '1.0.0', description: 'Plays nothing' };

  /** @returns {import('juggler/soundscape').SoundEnsemble} An ensemble of nothing. */
  createEnsemble() {
    const nothing = () => {};
    return {
      createPerformer: () => ({ setState: nothing, gesture: nothing, signal: nothing, setLevels: nothing, restore: nothing, dispose: nothing }),
      advance: nothing,
      roomChanged: nothing,
      dispose: nothing,
    };
  }
}

/** Let lock grants and their continuations run. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/**
 * @param {import('../../js/services/sonic/room.js').RoomOptions} opts
 * @param {FakeRoom[]} rooms
 * @returns {import('../../js/services/sonic/room.js').Room} A room that records its calls.
 */
function fakeRoom(opts, rooms) {
  /** @type {FakeRoom} */
  const rec = { opts, calls: [] };
  rooms.push(rec);
  /**
   * @param {string} fn
   * @returns {(...args: any[]) => void} A recorder.
   */
  const r = (fn) => (...args) => { rec.calls.push({ fn, args }); };
  return {
    addDesk: r('addDesk'), removeDesk: r('removeDesk'), arrange: r('arrange'), apply: r('apply'), restore: r('restore'),
    advance: r('advance'), setMute: r('setMute'), setVolume: r('setVolume'), fadeOut: r('fadeOut'), dispose: r('dispose'),
    disabled: false,
  };
}

/**
 * @param {FakeRoom|undefined} room
 * @param {string} fn
 * @returns {RoomCall[]} Its calls to `fn`.
 */
const callsTo = (room, fn) => (room?.calls ?? []).filter((c) => c.fn === fn);

/**
 * One window of a project, with fakes for everything outside the service.
 * @param {import('../../js/services/sonic/sound-owner.js').LockManagerLike|null} locks - Shared between the windows of one project.
 * @param {{ focused?: boolean, mode?: 'off'|'chimes'|'soundscape', createRoom?: (opts: import('../../js/services/sonic/room.js').RoomOptions) => import('../../js/services/sonic/room.js').Room,
 *   ac?: object, soundscapeClass?: typeof Soundscape, report?: (source: string, error: unknown) => void }} [options]
 * @returns {any} The rig.
 */
function windowRig(locks, { focused = false, mode = 'soundscape', createRoom: makeRoom, ac = { currentTime: 50 }, soundscapeClass = QuietSoundscape, report = () => {} } = {}) {
  const prefs = { mode, soundscape: 'fake/a', volume: 0.5 };
  /** @type {Set<() => void>} */
  const prefsFns = new Set();
  /** @type {(fn: () => void) => () => void} */
  const onPrefs = (fn) => { prefsFns.add(fn); return () => { prefsFns.delete(fn); }; };
  /** @type {FakeRoom[]} */
  const rooms = [];
  /** @type {{ opts: FeedOptions, stopped: boolean, stop: () => void }[]} */
  const feeds = [];
  /** @type {Set<() => void>} */
  const rebuilt = new Set();
  /** @type {(() => void)[]} */
  const laters = [];
  const rig = {
    prefs, rooms, feeds, laters, focused, hidden: false, now: 100, order: ['c2', 'c1'], soundscapeClass, muted: false,
    /** @type {(() => void)|null} */ pump: null,
    /** The prefs changed. */
    prefsFn() { for (const fn of [...prefsFns]) fn(); },
    /** @type {(() => void)|null} */ focusFn: null,
    /** @type {(() => void)|null} */ reorderFn: null,
    /** @type {import('../../js/services/sonic/sound-owner.js').SoundOwner|null} */ owner: null,
    /** @type {import('../../js/services/sonic/soundscape-player.js').SoundscapePlayer|null} */ player: null,
    get room() { return rooms.at(-1); },
    get feed() { return feeds.at(-1); },
    /** @param {FeedBatch} b */
    batch(b) { rig.feed?.opts.onBatch(b); },
    rebuild() { for (const fn of [...rebuilt]) fn(); },
    runLaters() { for (const fn of laters.splice(0)) fn(); },
    /** The window closes. */
    close() { rig.player?.stop(); rig.owner?.stop(); },
  };
  rig.owner = createSoundOwner({
    wanted: () => prefs.mode !== 'off',
    onPrefs,
    locks,
    hasFocus: () => rig.focused,
    onFocus: (fn) => { rig.focusFn = fn; return () => { rig.focusFn = null; }; },
    report,
  });
  rig.player = createSoundscapePlayer({
    getPrefs: () => ({ enabled: prefs.mode === 'soundscape', soundscape: prefs.soundscape, volume: prefs.volume }),
    onPrefs,
    resolveSoundscape: (stored) => ({ key: stored, name: stored, SoundscapeClass: rig.soundscapeClass }),
    createFeed: (opts) => {
      const f = { opts, stopped: false, stop() { f.stopped = true; } };
      feeds.push(f);
      return f;
    },
    owner: rig.owner,
    mute: { get muted() { return rig.muted; }, onChange: () => () => {} },
    whenAudioRuns: (fn) => fn(/** @type {AudioContext} */ (ac)),
    onContextRebuilt: (fn) => { rebuilt.add(fn); return () => { rebuilt.delete(fn); }; },
    audioSink: (c) => /** @type {AudioNode} */ ('destination' in c ? c.destination : {}),
    createRoom: makeRoom ?? ((opts) => fakeRoom(opts, rooms)),
    order: () => rig.order,
    onReorder: (fn) => { rig.reorderFn = fn; return () => { rig.reorderFn = null; }; },
    hidden: () => rig.hidden,
    now: () => rig.now,
    every: (fn) => { rig.pump = fn; return () => { if (rig.pump === fn) rig.pump = null; }; },
    later: (fn) => { laters.push(fn); },
    report,
  });
  return rig;
}

/**
 * @param {Record<string, unknown>[]} events
 * @param {{ reset?: boolean, silent?: boolean }} [kind]
 * @returns {FeedBatch} A batch.
 */
const batch = (events, { reset = false, silent = reset } = {}) => ({ reset, silent, events: /** @type {FeedEvent[]} */ (events) });

/**
 * @returns {Promise<TestResult>} Resolves to counts of passed/failed assertions and any error messages.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => (void | Promise<void>)} fn
   */
  async function run(label, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await run('off by default; switched on it plays, switched off it fades and lets go', async () => {
    const locks = fakeLocks();
    const w = windowRig(locks, { focused: true, mode: 'off' });
    await settle();
    assert(w.feeds.length === 0 && w.rooms.length === 0 && !locks.held, 'it played while off');
    w.prefs.mode = 'soundscape';
    w.prefsFn?.();
    await settle();
    assert(w.owner.isOwner && locks.held, 'switched on, it did not take the room');
    assert(w.feeds.length === 1 && w.rooms.length === 1, `${w.feeds.length} feeds, ${w.rooms.length} rooms`);
    assert(w.room.opts.soundscapeId === 'fake/a' && w.room.opts.volume === 0.5, `room: ${w.room.opts.soundscapeId} at ${w.room.opts.volume}`);
    assert(callsTo(w.room, 'arrange').at(-1)?.args[0]?.join(',') === 'c2,c1', 'the room was not laid out in sidebar order');
    w.prefs.mode = 'off';
    w.prefsFn?.();
    await settle();
    assert(w.feed.stopped, 'switched off, it kept listening');
    assert(callsTo(w.room, 'fadeOut').length === 1 && callsTo(w.room, 'dispose').length === 0, 'it did not fade out first');
    w.runLaters();
    assert(callsTo(w.room, 'dispose').length === 1, 'the faded room was not disposed');
    assert(!w.owner.isOwner && !locks.held, 'switched off, it kept the lock');
    w.close();
  });

  await run('with no way to agree on an owner nothing plays, and every window chimes', async () => {
    const a = windowRig(null, { focused: true });
    const b = windowRig(null);
    await settle();
    for (const w of [a, b]) {
      assert(w.feeds.length === 0 && w.rooms.length === 0 && !w.owner.isOwner, 'it played with no way to agree on an owner');
      assert(w.owner.chimes, 'a window with no way to agree on an owner must still chime');
      w.close();
    }
  });

  await run('one window of a project chimes: the owner, held with chimes alone', async () => {
    const locks = fakeLocks();
    const a = windowRig(locks, { focused: true, mode: 'chimes' });
    await settle();
    const b = windowRig(locks, { mode: 'chimes' });
    await settle();
    assert(a.owner.chimes && !b.owner.chimes, `chimes: a=${a.owner.chimes} b=${b.owner.chimes}`);
    assert(a.feeds.length === 0 && a.rooms.length === 0, 'chimes alone built a room');
    a.close();
    await settle();
    assert(b.owner.chimes, 'closing the owner did not hand the chime on');
    b.close();
    await settle();
    assert(!locks.held, 'the lock outlived both windows');
  });

  await run('from a soundscape to chimes the room fades and the window keeps the sound; back again, it returns', async () => {
    const locks = fakeLocks();
    const w = windowRig(locks, { focused: true });
    await settle();
    assert(w.feeds.length === 1 && w.rooms.length === 1, 'precondition: playing');
    w.prefs.mode = 'chimes';
    w.prefsFn();
    await settle();
    assert(w.feed.stopped && callsTo(w.room, 'fadeOut').length === 1, 'the room played on under chimes');
    assert(w.owner.isOwner && locks.held, 'switching to chimes let the sound go');
    w.prefs.mode = 'soundscape';
    w.prefsFn();
    await settle();
    assert(w.feeds.length === 2 && w.rooms.length === 2 && !w.feed.stopped, 'the room did not come back');
    w.close();
  });

  await run('a late join takes up the room silently, then plays what happens next', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([
      { t: 30, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null },
      { t: 60, desk: 'c1/t1', e: 'desk.start', conv: 'c1', parent: 'c1' },
      { t: 80, desk: 'c1/t1', e: 'tool.start', id: 'x', cat: 'run' },
      { t: 90, desk: 'c1', e: 'phase', v: 'thinking' },
    ], { reset: true }));
    const adds = callsTo(w.room, 'addDesk').map((c) => `${c.args[0]}<${c.args[1]?.parentId ?? ''}:${c.args[1]?.depth}`).join(' ');
    assert(adds === 'c1<:0 c1/t1<c1:1', `desks: ${adds}`);
    const restored = (callsTo(w.room, 'restore').at(-1)?.args[0] ?? []).map((/** @type {{desk: string, state: string}} */ s) => `${s.desk}=${s.state}`).sort().join(' ');
    assert(restored === 'c1/t1=long c1=thinking', `restored: ${restored}`);
    assert(callsTo(w.room, 'apply').length === 0, `the snapshot was played as ${callsTo(w.room, 'apply').length} cues`);
    w.now = 101;
    w.batch(batch([{ t: 101, desk: 'c1/t1', e: 'tool.end', id: 'x', ok: true }]));
    const kinds = callsTo(w.room, 'apply').map((c) => c.args[0].kind ?? c.args[0].type);
    assert(kinds.includes('end:run'), `the next event was not played: ${kinds.join(',')}`);
    const when = callsTo(w.room, 'apply')[0]?.args[1] ?? 0;
    assert(when >= 50, `played at audio time ${when}, before the context's clock`);
    w.close();
  });

  await run('a seed restores its own desk and nothing else, with no cue', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([{ t: 99, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }, { t: 99, desk: 'c1', e: 'phase', v: 'streaming', tps: 40 }], { reset: true }));
    w.batch(batch([{ t: 100, desk: 'c9', e: 'desk.start', conv: 'c9', parent: null }, { t: 100, desk: 'c9', e: 'phase', v: 'thinking' }], { silent: true }));
    const last = (callsTo(w.room, 'restore').at(-1)?.args[0] ?? []).map((/** @type {{desk: string}} */ s) => s.desk).join(',');
    assert(last === 'c9', `the seed restored ${last}`);
    assert(callsTo(w.room, 'apply').length === 0, 'the seed was played');
    w.close();
  });

  await run('a rebuilt context gets a new room with the picture as it stands, closed desks gone, and no cues', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([
      { t: 90, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null },
      { t: 91, desk: 'c1/t1', e: 'desk.start', conv: 'c1', parent: 'c1' },
      { t: 92, desk: 'c1', e: 'phase', v: 'thinking' },
      { t: 93, desk: 'c1/t1', e: 'phase', v: 'streaming', tps: 30 },
    ], { reset: true }));
    w.batch(batch([{ t: 100, desk: 'c1/t1', e: 'desk.end' }]));
    const old = w.room;
    assert(callsTo(old, 'removeDesk').map((c) => c.args[0]).join(',') === 'c1/t1', 'the closed desk did not leave the room');
    w.rebuild();
    assert(w.rooms.length === 2 && callsTo(old, 'dispose').length === 1, 'the old room was not replaced');
    assert(callsTo(w.room, 'addDesk').map((c) => c.args[0]).join(',') === 'c1', `the new room's desks: ${callsTo(w.room, 'addDesk').map((c) => c.args[0])}`);
    const restored = (callsTo(w.room, 'restore').at(-1)?.args[0] ?? []).map((/** @type {{desk: string, state: string}} */ s) => `${s.desk}=${s.state}`).join(' ');
    assert(restored === 'c1=thinking', `the new room restored ${restored}`);
    assert(callsTo(w.room, 'apply').length === 0, 'the rebuild played cues');
    w.close();
  });

  await run('a new soundscape swaps the room and keeps the picture; a new volume keeps the room', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([{ t: 99, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }, { t: 99, desk: 'c1', e: 'phase', v: 'thinking' }], { reset: true }));
    w.prefs.volume = 0.9;
    w.prefsFn?.();
    assert(w.rooms.length === 1 && callsTo(w.room, 'setVolume').at(-1)?.args[0] === 0.9, 'the volume was not applied live');
    const old = w.room;
    w.prefs.soundscape = 'fake/b';
    w.prefsFn?.();
    assert(w.rooms.length === 2 && w.room.opts.soundscapeId === 'fake/b' && w.room.opts.volume === 0.9, `new room: ${w.room.opts.soundscapeId}`);
    assert(callsTo(old, 'fadeOut').length === 1, 'the old soundscape was not faded out');
    assert((callsTo(w.room, 'restore').at(-1)?.args[0] ?? []).some((/** @type {{desk: string, state: string}} */ s) => s.desk === 'c1' && s.state === 'thinking'), 'the new soundscape did not take up the picture');
    w.runLaters();
    assert(callsTo(old, 'dispose').length === 1, 'the old soundscape was never let go');
    w.close();
  });

  // An extension reload brings a new class under the same key; an author who
  // edits their soundscape must hear the edit, not the class they started with.
  await run('a reloaded soundscape under the same key replaces the room and keeps the picture', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([{ t: 99, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }, { t: 99, desk: 'c1', e: 'phase', v: 'thinking' }], { reset: true }));
    const old = w.room;
    class ReloadedSoundscape extends QuietSoundscape {}
    w.soundscapeClass = ReloadedSoundscape;
    w.player.refresh();
    assert(w.rooms.length === 2, `the reloaded class did not get a room (${w.rooms.length} rooms)`);
    assert(w.room.opts.soundscape instanceof ReloadedSoundscape && w.room.opts.soundscapeId === 'fake/a', 'the new room does not play the reloaded class');
    assert(callsTo(old, 'fadeOut').length === 1, 'the old class was not faded out');
    assert((callsTo(w.room, 'restore').at(-1)?.args[0] ?? []).some((/** @type {{desk: string, state: string}} */ s) => s.desk === 'c1' && s.state === 'thinking'), 'the reloaded class did not take up the picture');
    assert(callsTo(w.room, 'apply').length === 0, 'the reload played cues');
    w.player.refresh();
    assert(w.rooms.length === 2, 'a refresh with nothing reloaded rebuilt the room');
    w.close();
  });

  await run('one window plays a project: focus takes the room, and closing the owner hands it back', async () => {
    const locks = fakeLocks();
    const a = windowRig(locks, { focused: true });
    await settle();
    const b = windowRig(locks, { focused: false });
    await settle();
    assert(a.owner.isOwner && !b.owner.isOwner && b.feeds.length === 0, 'both windows play');
    a.focused = false;
    b.focused = true;
    b.focusFn?.();
    await settle();
    assert(b.owner.isOwner && !a.owner.isOwner, `after focus: a=${a.owner.isOwner} b=${b.owner.isOwner}`);
    assert(a.feed.stopped && callsTo(a.room, 'fadeOut').length === 1, 'the window that lost the room kept playing');
    assert(b.feeds.length === 1 && b.rooms.length === 1, 'the focused window did not start');
    b.close();
    await settle();
    assert(a.owner.isOwner && a.feeds.length === 2, 'closing the owner did not hand the room back');
    a.close();
    await settle();
    assert(!locks.held, 'the lock outlived both windows');
  });

  // A page served over plain HTTP from another machine is not a secure context
  // and has no Web Locks; its windows share the room over a BroadcastChannel.
  await run('without Web Locks a channel shares the room: focus takes it, closing the owner hands it back', async () => {
    const bus = fakeBus();
    const a = windowRig(bus.locks(), { focused: true });
    await settleBus();
    const b = windowRig(bus.locks(), { focused: false });
    await settleBus();
    assert(a.owner.isOwner && !b.owner.isOwner, `on opening: a=${a.owner.isOwner} b=${b.owner.isOwner}`);
    assert(a.feeds.length === 1 && !a.feed.stopped, 'a window opened in the background interrupted the one playing');
    a.focused = false;
    b.focused = true;
    b.focusFn?.();
    await settleBus();
    assert(b.owner.isOwner && !a.owner.isOwner, `after focus: a=${a.owner.isOwner} b=${b.owner.isOwner}`);
    assert(a.feed.stopped && callsTo(a.room, 'fadeOut').length === 1, 'the window that lost the room kept playing');
    b.close();
    await settleBus();
    assert(a.owner.isOwner && !a.feed.stopped, 'closing the owner did not hand the room back');
    a.close();
  });

  await run('without Web Locks, when the owner\u2019s page goes, exactly one waiting window takes the room', async () => {
    const bus = fakeBus();
    const ownerLocks = bus.locks();
    const a = windowRig(ownerLocks, { focused: true });
    await settleBus();
    const b = windowRig(bus.locks());
    const c = windowRig(bus.locks());
    await settleBus();
    assert(a.owner.isOwner && !b.owner.isOwner && !c.owner.isOwner, 'the room was not the focused window\u2019s');
    ownerLocks.unload();
    await settleBus();
    const owners = [b, c].filter((w) => w.owner.isOwner).length;
    assert(owners === 1, `${owners} windows took the room`);
    b.close();
    c.close();
  });

  await run('an alert calls in the room while it can be heard, and is refused when it cannot', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([{ t: 99, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }], { reset: true }));
    assert(w.player.call('c1', 'approval') === true, 'a live room refused the call');
    const cue = callsTo(w.room, 'apply').at(-1)?.args[0];
    assert(cue?.type === 'signal' && cue.kind === 'call' && cue.detail === 'approval' && cue.desk === 'c1', `the room played ${JSON.stringify(cue)}`);
    assert(w.player.call('c9', 'done') === false, 'a call for a conversation the room has no desk for was taken');
    w.feed.opts.onLost?.();
    assert(w.player.call('c1', 'done') === false, 'a call was taken while the connection was down');
    w.close();
    const chimes = windowRig(fakeLocks(), { focused: true, mode: 'chimes' });
    await settle();
    assert(chimes.player.call('c1', 'done') === false, 'a call was taken with no room');
    chimes.close();
  });

  await run('a lost connection falls silent, nothing stalls, and the next picture restores it', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.batch(batch([{ t: 100, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }]));
    w.batch(batch([{ t: 100, desk: 'c1', e: 'phase', v: 'streaming', tps: 40 }]));
    w.feed.opts.onLost?.();
    assert(callsTo(w.room, 'setVolume').at(-1)?.args[0] === 0, 'it did not fall silent');
    w.now = 200;
    w.pump?.();
    const stalled = callsTo(w.room, 'apply').filter((c) => c.args[0].kind === 'stalled');
    assert(stalled.length === 0, 'a desk was called stalled while the connection was down');
    w.batch(batch([{ t: 199, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }, { t: 199, desk: 'c1', e: 'phase', v: 'streaming', tps: 40 }], { reset: true }));
    assert(callsTo(w.room, 'setVolume').at(-1)?.args[0] === 0.5, 'the next picture did not restore the volume');
    w.close();
  });

  await run('the pump looks further ahead while the page is hidden', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.pump?.();
    const seen = callsTo(w.room, 'advance').at(-1)?.args[0] ?? 0;
    w.hidden = true;
    w.pump?.();
    const hidden = callsTo(w.room, 'advance').at(-1)?.args[0] ?? 0;
    assert(Math.abs(hidden - seen - 0.9) < 1e-9, `hidden lookahead is ${hidden - seen} s past the visible one`);
    w.close();
  });

  await run('desks follow the sidebar when it is reordered', async () => {
    const w = windowRig(fakeLocks(), { focused: true });
    await settle();
    w.order = ['c1', 'c2'];
    w.reorderFn?.();
    assert(callsTo(w.room, 'arrange').at(-1)?.args[0]?.join(',') === 'c1,c2', 'a reorder did not re-lay the room');
    w.close();
  });

  await run('a soundscape that keeps faulting is switched off, and the service carries on', async () => {
    class FaultySoundscape extends Soundscape {
      static MANIFEST = { id: 'faulty', name: 'Faulty', version: '1.0.0', description: 'Throws on every state' };

      /** @returns {import('juggler/soundscape').SoundEnsemble} An ensemble whose performers throw. */
      createEnsemble() {
        const boom = () => { throw new Error('boom'); };
        return {
          createPerformer: () => ({ setState: boom, gesture: boom, signal: boom, setLevels: boom, restore: boom, dispose: () => {} }),
          advance: () => {},
          roomChanged: () => {},
          dispose: () => {},
        };
      }
    }
    /** @type {string[]} */
    const reports = [];
    /** @type {import('../../js/services/sonic/room.js').Room[]} */
    const real = [];
    const ac = new window.OfflineAudioContext(2, 22050, 22050);
    const w = windowRig(fakeLocks(), {
      focused: true, ac, soundscapeClass: FaultySoundscape,
      createRoom: (opts) => {
        const room = createRoom({ ...opts, acquire: () => () => {}, report: (source) => { reports.push(source); } });
        real.push(room);
        return room;
      },
    });
    await settle();
    w.batch(batch([{ t: 100, desk: 'c1', e: 'desk.start', conv: 'c1', parent: null }]));
    for (const [i, v] of ['thinking', 'streaming', 'preparing', 'thinking', 'streaming'].entries()) {
      w.now = 100 + i;
      w.batch(batch([{ t: w.now, desk: 'c1', e: 'phase', v }]));
      w.pump?.();
    }
    assert(real.length === 1 && real[0]?.disabled === true, 'the faulting soundscape was not switched off');
    assert(reports.includes('sonic'), `reports: ${reports.join(',')}`);
    assert(w.owner.isOwner && !w.feed.stopped, 'the service stopped with the soundscape');
    w.close();
  });

  await run('a soundscape whose constructor throws is reported, and the window keeps the room without looping', async () => {
    class BrokenSet extends QuietSoundscape {
      constructor() {
        super();
        throw new Error('no samples');
      }
    }
    /** @type {string[]} */
    const reports = [];
    const locks = fakeLocks();
    const w = windowRig(locks, { focused: true, soundscapeClass: BrokenSet, report: (source) => { reports.push(source); } });
    await settle();
    assert(reports.join(',') === 'soundscape:fake/a', `reports: ${reports.join(',')}`);
    assert(w.owner.isOwner && w.feeds.length === 1 && w.rooms.length === 0, `owner=${w.owner.isOwner}, ${w.feeds.length} feeds, ${w.rooms.length} rooms`);
    w.close();
    await settle();
    assert(!locks.held, 'the lock outlived the window');
  });

  return { passed, failed, errors };
}
