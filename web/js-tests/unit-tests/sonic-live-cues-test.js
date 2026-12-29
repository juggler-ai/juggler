//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Live cues end to end: frames shaped as the worker sends them
 * (`cmd/juggler/worker/activity_feed.go`) through the real activity feed, the
 * window's shared listeners, the live soundscape player, a real room and the
 * real attention manager. Only the transport, the audio context (offline) and
 * the chime are fakes.
 *
 * What goes wrong here is heard, not seen: a question that should call out in
 * the room plays the generic chime instead, because the worker never opens a
 * desk for a conversation's root and its picture leaves an idle root out; a
 * sub-thread's `done` cut off by its own `thread.end` in the same batch; an
 * alert folded into the picture a newly enabled soundscape asked for, and never
 * heard. Every case here feeds the wire, never `desk.start` straight into the
 * player, which is how those bugs hid.
 * @module unit-tests/sonic-live-cues-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape from '../../sdk/soundscape.js';
import { loadSamples } from '../../sdk/soundscape.js';
import { createActivityFeed, listenToActivity } from '../../js/services/sonic/activity-feed.js';
import { createSoundscapePlayer } from '../../js/services/sonic/soundscape-player.js';
import { createRoom } from '../../js/services/sonic/room.js';
import { hashSeed } from '../../js/services/sonic/rng.js';
import { initAttention, __attention } from '../../js/utils/attention-manager.js';
import { getAttentionPrefs, saveAttentionPrefs } from '../../js/utils/attention-prefs.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/** @typedef {import('../../js/services/sonic/activity-feed.js').ActivityFrame} ActivityFrame */
/** @typedef {import('../../js/protocol/server-wire-types.gen.js').ActivityDelta} ActivityDelta */

/** Server clock, Unix ms. */
const SERVER_NOW = 1_700_000_000_000;

/**
 * What one performer was asked to do, by desk seed.
 * @typedef {{ depth: number, calls: string[], disposed: boolean }} PerfLog
 */

/** @type {Map<string, PerfLog>} */
const perfs = new Map();

/**
 * @param {string} desk - A desk id.
 * @returns {PerfLog|undefined} What its performer was asked to do.
 */
const perfOf = (desk) => perfs.get(hashSeed(desk).toString(36));

/** A soundscape that writes down every call its performers get, and plays nothing. */
class RecordingSoundscape extends Soundscape {
  static MANIFEST = { id: 'recording', name: 'Recording', version: '1.0.0', description: 'Records its calls' };

  /** @returns {import('juggler/soundscape').SoundEnsemble} An ensemble that records. */
  createEnsemble() {
    return {
      createPerformer: (seed, { depth = 0 }) => {
        /** @type {PerfLog} */
        const log = { depth, calls: [], disposed: false };
        perfs.set(seed, log);
        return {
          setState: (state) => { log.calls.push(`state:${state}`); },
          gesture: (kind) => { log.calls.push(`gesture:${kind}`); },
          signal: (kind, _when, detail) => { log.calls.push(`signal:${kind}${typeof detail === 'string' ? `:${detail}` : ''}`); },
          setLevels: () => {},
          restore: (snap) => { log.calls.push(`restore:${snap.state}`); },
          dispose: () => { log.disposed = true; },
        };
      },
      advance: () => {},
      roomChanged: () => {},
      dispose: () => {},
    };
  }
}

/**
 * The server end, faked: the activity topic and its picture.
 * @returns {{ create: (opts: import('../../js/services/sonic/activity-feed.js').ActivityFeedOptions) => ReturnType<typeof createActivityFeed>,
 *   push: (f: ActivityFrame) => void, reconnect: () => void, fetches: ((f: ActivityFrame) => void)[], now: number }} The transport.
 */
function transport() {
  /** @type {((event: unknown) => void)|null} */
  let listener = null;
  /** @type {(() => void)|undefined} */
  let onResync;
  /** @type {((f: ActivityFrame) => void)[]} */
  const fetches = [];
  const tp = {
    now: 100,
    fetches,
    create: (/** @type {import('../../js/services/sonic/activity-feed.js').ActivityFeedOptions} */ opts) => createActivityFeed({
      ...opts,
      subscribe: (_topic, _key, fn, o) => {
        listener = fn;
        onResync = o.onResync;
        return () => { listener = null; };
      },
      fetchSnapshot: () => new Promise((resolve) => { fetches.push(resolve); }),
      onClose: () => () => {},
      now: () => tp.now,
      schedule: () => {},
    }),
    push: (/** @type {ActivityFrame} */ f) => listener?.(f),
    reconnect: () => onResync?.(),
  };
  return tp;
}

/**
 * A frame as the worker's index sends it. A root's deltas carry no `thread`.
 * @param {number} rev
 * @param {string} conv
 * @param {Partial<ActivityDelta>[]} events
 * @param {{ now?: number }} [extra]
 * @returns {ActivityFrame} The frame.
 */
function frame(rev, conv, events, extra = {}) {
  return {
    type: 'activity', epoch: 'e1', rev, ...extra,
    events: events.map((e) => /** @type {ActivityDelta} */ ({ t: SERVER_NOW, conv, e: 'phase', ...e })),
  };
}

/** @type {{ stop: () => void }[]} Every window a case made, stopped after it whether it passed or not. */
const rigs = [];

/** Let resolved reads and their continuations run. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/**
 * The window: attention listening first, as app.js wires it, then the live
 * soundscape, each on the shared feed over a fake transport.
 * @returns {Promise<any>} The rig.
 */
async function windowRig() {
  const tp = transport();
  const ac = new window.OfflineAudioContext(2, 44100, 44100);
  /** @type {(() => void)[]} */
  const laters = [];
  const rig = {
    tp,
    chimes: 0,
    /** @type {import('../../js/services/sonic/soundscape-player.js').SoundscapePlayer|null} */
    player: null,
    laters,
    /** Start the live soundscape: it joins the feed already open. */
    startPlayer() {
      rig.player = createSoundscapePlayer({
        getPrefs: () => ({ enabled: true, soundscape: 'test/recording', volume: 0.5 }),
        onPrefs: () => () => {},
        resolveSoundscape: () => ({ key: 'test/recording', name: 'Recording', extensionId: 'test', SoundscapeClass: RecordingSoundscape }),
        createFeed: (listener) => ({ stop: listenToActivity(listener, tp.create) }),
        owner: { isOwner: true, onChange: () => () => {} },
        mute: { muted: false, onChange: () => () => {} },
        whenAudioRuns: (fn) => fn(/** @type {AudioContext} */ (/** @type {unknown} */ (ac))),
        onContextRebuilt: () => () => {},
        audioSink: (c) => c.destination,
        createRoom: (opts) => createRoom({
          ...opts, acquire: () => () => {}, report: () => {},
          later: (fn) => { laters.push(fn); return () => {}; },
        }),
        loadSamples,
        order: () => [],
        onReorder: () => () => {},
        hidden: () => false,
        now: () => tp.now,
        every: () => () => {},
        later: (fn) => { laters.push(fn); },
        report: () => {},
      });
    },
    stop() {
      rig.player?.stop();
      initAttention(/** @type {any} */ (session), { listen: () => () => {}, owner: { chimes: false }, chime: () => {}, call: () => false });
    },
  };
  const session = {
    conversations: new Map(),
    visibleConversationId: null,
    subscribe() {},
    bumpConversation() {},
  };
  initAttention(/** @type {any} */ (session), {
    listen: (listener) => listenToActivity(listener, tp.create),
    owner: { chimes: true },
    chime: () => { rig.chimes++; },
    call: (conv, detail, desk) => rig.player?.call(conv, detail, desk) ?? false,
  });
  rigs.push(rig);
  return rig;
}

/**
 * @param {string|undefined} desk
 * @param {string} what - A recorded call.
 * @returns {number} How often the desk's performer got it.
 */
const count = (desk, what) => (desk ? perfOf(desk)?.calls.filter((c) => c === what).length ?? 0 : 0);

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
   * @param {() => Promise<void>} fn
   */
  async function run(label, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // The feed is the window's one: a case that left a listener on it would
      // hand the next case its transport.
      for (const rig of rigs.splice(0)) rig.stop();
    }
  }

  const before = getAttentionPrefs();
  saveAttentionPrefs({ soundMode: 'soundscape', notify: false });
  __attention.setFocusedForTest(false);
  /** @type {string[]} */
  const flagged = [];

  try {
    await run('a wait on a root the worker never opened calls in the room, and no chime plays', async () => {
      const w = await windowRig();
      w.tp.fetches[0]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      w.startPlayer();
      w.tp.fetches[1]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      flagged.push('cue-a');
      // The conversation's first word is the wait: no phase, no thread.start.
      w.tp.push(frame(1, 'cue-a', [{ e: 'waiting', id: 'w1', kind: 'approval' }]));
      assert(w.chimes === 0, `${w.chimes} chime(s) played for a wait the room could call`);
      assert(count('cue-a', 'signal:call:approval') === 1, `the root's calls: ${perfOf('cue-a')?.calls.join(',') ?? '(no performer)'}`);
      assert(__attention.alertsFor('cue-a') === 1, `${__attention.alertsFor('cue-a')} alerts`);
      w.stop();
    });

    await run('a sub-thread\u2019s wait calls on its own desk; its done rings out past its end; a finished turn calls, unchimed', async () => {
      const w = await windowRig();
      w.tp.fetches[0]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      w.startPlayer();
      w.tp.fetches[1]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      flagged.push('cue-b');
      w.tp.push(frame(1, 'cue-b', [{ e: 'phase', v: 'thinking' }]));
      w.tp.push(frame(2, 'cue-b', [{ e: 'thread.start', thread: 't1', parent: '' }, { e: 'phase', thread: 't1', v: 'streaming' }]));
      assert(perfOf('cue-b/t1')?.depth === 1, `the sub-thread sits at depth ${perfOf('cue-b/t1')?.depth}`);
      w.tp.push(frame(3, 'cue-b', [{ e: 'waiting', thread: 't1', id: 'q1', kind: 'question' }]));
      assert(count('cue-b/t1', 'signal:call:question') === 1, `the sub-thread's calls: ${perfOf('cue-b/t1')?.calls.join(',')}`);
      w.tp.push(frame(4, 'cue-b', [{ e: 'waiting.clear', thread: 't1', id: 'q1' }]));
      w.tp.push(frame(5, 'cue-b', [{ e: 'turn', thread: 't1', result: 'done' }, { e: 'thread.end', thread: 't1' }]));
      w.tp.push(frame(6, 'cue-b', [{ e: 'turn', result: 'done' }]));
      assert(count('cue-b', 'signal:done') === 1 && count('cue-b', 'signal:call:done') === 1,
        `the root's calls: ${perfOf('cue-b')?.calls.join(',')}`);
      assert(w.chimes === 0, `${w.chimes} chime(s) on top of the room's calls`);
      assert(__attention.alertsFor('cue-b') === 2, `${__attention.alertsFor('cue-b')} alerts`);
      w.stop();
    });

    await run('a sub-thread\u2019s result rings out past the end that comes in the same batch, then the desk goes', async () => {
      const w = await windowRig();
      w.tp.fetches[0]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      w.startPlayer();
      w.tp.fetches[1]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      w.tp.push(frame(1, 'cue-e', [{ e: 'thread.start', thread: 't1', parent: '' }, { e: 'phase', thread: 't1', v: 'streaming' }]));
      // The worker sends a sub-thread's result and its end in one batch.
      w.tp.push(frame(2, 'cue-e', [{ e: 'turn', thread: 't1', result: 'failed' }, { e: 'thread.end', thread: 't1' }]));
      const child = perfOf('cue-e/t1');
      assert(count('cue-e/t1', 'signal:failed') === 1, `the sub-thread's failure was never played: ${child?.calls.join(',')}`);
      assert(child?.disposed === false, 'the sub-thread was disposed in the batch that scheduled its failure, cutting it off');
      assert(child?.calls.at(-1) !== 'state:writing', 'the leaving sub-thread was left at work');
      for (const fn of w.laters.splice(0)) fn();
      assert(child?.disposed === true, 'the sub-thread was never let go once its failure had rung');
    });

    await run('a picture without the idle root, and a reconnect, still leave the root there to call', async () => {
      const w = await windowRig();
      // The index's picture: a live sub-thread, and no root (at rest, it has no desk there).
      w.tp.fetches[0]?.(frame(3, 'cue-c', [{ e: 'thread.start', thread: 't1', parent: '' }, { e: 'phase', thread: 't1', v: 'streaming' }], { now: SERVER_NOW }));
      await settle();
      w.startPlayer();
      w.tp.fetches[1]?.(frame(3, 'cue-c', [{ e: 'thread.start', thread: 't1', parent: '' }, { e: 'phase', thread: 't1', v: 'streaming' }], { now: SERVER_NOW }));
      await settle();
      flagged.push('cue-c');
      assert(perfOf('cue-c/t1')?.depth === 1, `from the picture the sub-thread sits at depth ${perfOf('cue-c/t1')?.depth}`);
      w.tp.push(frame(4, 'cue-c', [{ e: 'waiting', id: 'a1', kind: 'approval' }]));
      assert(count('cue-c', 'signal:call:approval') === 1 && w.chimes === 0, `after the picture: calls ${perfOf('cue-c')?.calls.join(',')}, ${w.chimes} chimes`);
      w.tp.reconnect();
      w.tp.fetches[2]?.(frame(9, 'x', [], { now: SERVER_NOW }));
      await settle();
      w.tp.push(frame(10, 'cue-c', [{ e: 'turn', result: 'failed' }]));
      assert(w.chimes === 0, `after a reconnect the root's failure chimed (${w.chimes})`);
      assert(count('cue-c', 'signal:call:failed') === 1, `after a reconnect: ${perfOf('cue-c')?.calls.join(',')}`);
      w.stop();
    });

    await run('enabling the soundscape neither swallows an alert in flight nor replays one', async () => {
      const w = await windowRig();
      w.tp.fetches[0]?.(frame(0, 'x', [], { now: SERVER_NOW }));
      await settle();
      flagged.push('cue-d');
      // The soundscape is switched on: it joins and asks for a picture...
      w.startPlayer();
      // ...and a wait arrives while that read is out. The picture will cover it.
      w.tp.push(frame(1, 'cue-d', [{ e: 'waiting', id: 'w1', kind: 'approval' }]));
      assert(__attention.alertsFor('cue-d') === 1, `the wait heard while the soundscape caught up raised ${__attention.alertsFor('cue-d')} alerts`);
      // The picture is taken at rev 2, whose frame (the wait answered) is still on its way.
      w.tp.fetches[1]?.(frame(2, 'cue-d', [{ e: 'phase', v: 'tools' }], { now: SERVER_NOW }));
      await settle();
      assert(__attention.alertsFor('cue-d') === 1, `the soundscape's picture replayed the alert (${__attention.alertsFor('cue-d')})`);
      w.tp.push(frame(2, 'cue-d', [{ e: 'waiting.clear', id: 'w1' }, { e: 'phase', v: 'tools' }]));
      assert(count('cue-d', 'signal:answered') === 0, 'the soundscape heard again what its picture already covered');
      const chimesBefore = w.chimes;
      w.tp.push(frame(3, 'cue-d', [{ e: 'waiting', id: 'w2', kind: 'question' }]));
      assert(__attention.alertsFor('cue-d') === 2, `the next wait raised ${__attention.alertsFor('cue-d') - 1} alerts`);
      assert(count('cue-d', 'signal:call:question') === 1 && w.chimes === chimesBefore,
        `once caught up the room did not take the call: ${perfOf('cue-d')?.calls.join(',')}`);
      w.stop();
    });

    await run('a desk that leaves with nothing left to ring goes at once', async () => {
      const ac = new window.OfflineAudioContext(2, 4410, 44100);
      /** @type {(() => void)[]} */
      const laters = [];
      const room = createRoom({
        ctx: ac, soundscape: new RecordingSoundscape(), soundscapeId: 'test/recording', acquire: () => () => {}, report: () => {},
        later: (fn) => { laters.push(fn); return () => {}; },
      });
      room.addDesk('gone-at-once', { depth: 0 });
      room.apply({ type: 'state', desk: 'gone-at-once', t: 0, state: 'writing', prev: 'idle' }, 0.1);
      room.removeDesk('gone-at-once', 0.2);
      assert(perfOf('gone-at-once')?.disposed === true && laters.length === 0, 'a desk with no signal due was kept back');
      room.dispose();
    });
  } finally {
    __attention.setFocusedForTest(null);
    for (const id of flagged) __attention.clearForTest(id);
    saveAttentionPrefs({ soundMode: before.soundMode, notify: before.notify });
  }

  return { passed, failed, errors };
}
