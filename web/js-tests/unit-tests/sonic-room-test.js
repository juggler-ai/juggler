//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Room unit tests. The room owns every policy a soundscape is spared — which
 * gestures play, when signals start, ducking, silent restore, and switching off
 * a soundscape that keeps throwing — and all of it is silent when wrong. Each case
 * drives the room with a fake soundscape on an OfflineAudioContext, so decisions are
 * read from calls and levels from a render.
 * @module unit-tests/sonic-room-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape from '../../sdk/soundscape.js';
import { createRoom, placeDesks } from '../../js/services/sonic/room.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/** @typedef {{ fn: string, desk?: string, kind?: string, when?: number, args?: unknown[] }} Call */

const RATE = 22050;

/**
 * A fake soundscape that records every call. With `tone`, each performer holds a
 * constant level on its texture bus from time 0. With `throwOn`, that
 * performer method throws.
 * @param {{ tone?: number, throwOn?: string, gestures?: string[] }} [options]
 * @returns {{ soundscape: Soundscape, calls: Call[] }} The soundscape and its call log.
 */
function fakeSoundscape({ tone = 0, throwOn = '', gestures } = {}) {
  /** @type {Call[]} */
  const calls = [];
  class FakeSoundscape extends Soundscape {
    static MANIFEST = { id: 'fake', name: 'Fake', version: '1.0.0', description: 'Records calls', ...(gestures ? { gestures } : {}) };

    /**
     * @param {import('juggler/soundscape').SoundscapeHost} host
     * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
     */
    createEnsemble({ ctx }) {
      return {
        createPerformer: (seed, { buses }) => {
          const desk = seed;
          calls.push({ fn: 'createPerformer', desk });
          if (tone) {
            const src = ctx.createConstantSource();
            src.offset.value = tone;
            src.connect(buses.texture);
            src.start(0);
          }
          /**
           * @param {string} fn
           * @returns {(...args: unknown[]) => void} A recorder for `fn`.
           */
          const rec = (fn) => (...args) => {
            calls.push({ fn, desk, args, kind: typeof args[0] === 'string' ? args[0] : undefined, when: /** @type {number} */ (args[1]) });
            if (fn === throwOn) throw new Error(`${fn} exploded`);
          };
          return {
            setState: rec('setState'),
            gesture: rec('gesture'),
            signal: rec('signal'),
            setLevels: rec('setLevels'),
            restore: rec('restore'),
            dispose: rec('dispose'),
          };
        },
        advance: (until) => { calls.push({ fn: 'advance', when: until }); },
        roomChanged: (facts, when) => { calls.push({ fn: 'roomChanged', args: [facts], when }); },
        dispose: () => { calls.push({ fn: 'dispose' }); },
      };
    }
  }
  return { soundscape: new FakeSoundscape(), calls };
}

/**
 * RMS of a rendered buffer's first channel between two times, in dB.
 * @param {AudioBuffer} buf
 * @param {number} from - Seconds.
 * @param {number} to - Seconds.
 * @returns {number} Level in dBFS.
 */
function rmsDb(buf, from, to) {
  const d = buf.getChannelData(0);
  let sum = 0;
  const a = Math.floor(from * buf.sampleRate);
  const b = Math.floor(to * buf.sampleRate);
  for (let i = a; i < b; i++) sum += (d[i] ?? 0) ** 2;
  return 10 * Math.log10(sum / Math.max(1, b - a) + 1e-20);
}

/**
 * @param {Call[]} calls
 * @param {string} fn
 * @returns {Call[]} The calls to `fn`.
 */
const callsTo = (calls, fn) => calls.filter((c) => c.fn === fn);

/**
 * @param {number} seconds
 * @returns {OfflineAudioContext} A stereo offline context.
 */
const offline = (seconds) => new window.OfflineAudioContext(2, Math.ceil(RATE * seconds), RATE);

/** @returns {() => void} A lease release that does nothing. */
const noLease = () => () => {};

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

  /**
   * Make five desks busy, then send the same burst of gestures; return which
   * reached the soundscape.
   * @param {string} seed
   * @returns {string[]} `<desk> <kind> <when>` per gesture played.
   */
  function burst(seed) {
    const { soundscape, calls } = fakeSoundscape();
    const room = createRoom({ ctx: offline(1), soundscape, soundscapeId: '@test/fake', seed, acquire: noLease });
    const desks = ['a', 'b', 'c', 'd', 'e'];
    for (const desk of desks) room.apply({ type: 'state', desk, t: 0, state: 'writing', prev: 'idle' }, 0);
    for (let i = 0; i < 40; i++) {
      const desk = desks[i % 5] ?? 'a';
      const kind = ['start:read', 'start:search', 'start:edit'][i % 3] ?? 'start:read';
      room.apply({ type: 'gesture', desk, t: 0, kind }, 1 + i * 0.5);
    }
    return callsTo(calls, 'gesture').map((c) => `${c.desk} ${c.kind} ${c.when}`);
  }

  await run('gesture budget: coalescing, room gap, and crowd thinning repeat for a seed', () => {
    const one = burst('room-1');
    assert(one.length > 0 && one.length < 40, `expected some but not all of 40 gestures to play, got ${one.length}`);
    assert(JSON.stringify(one) === JSON.stringify(burst('room-1')), 'same seed, different decisions');

    const { soundscape, calls } = fakeSoundscape();
    const room = createRoom({ ctx: offline(1), soundscape, soundscapeId: '@test/fake', acquire: noLease });
    room.apply({ type: 'state', desk: 'a', t: 0, state: 'read', prev: 'idle' }, 0);
    room.apply({ type: 'gesture', desk: 'a', t: 0, kind: 'start:read' }, 1);
    room.apply({ type: 'gesture', desk: 'a', t: 0, kind: 'start:search' }, 2); // within 4 s: coalesced
    room.apply({ type: 'gesture', desk: 'b', t: 0, kind: 'start:edit' }, 2.1);
    room.apply({ type: 'gesture', desk: 'c', t: 0, kind: 'start:edit' }, 2.2); // within 0.35 s of b
    room.apply({ type: 'gesture', desk: 'c', t: 0, kind: 'start:run' }, 2.3); // a run always enters
    // The fake knows a desk only by its seed, a hash of the desk's id.
    const played = callsTo(calls, 'gesture').map((c) => c.kind);
    assert(JSON.stringify(played) === JSON.stringify(['start:read', 'start:edit', 'start:run']),
      `unexpected gestures played: ${played.join(', ')}`);
    assert(new Set(callsTo(calls, 'gesture').map((c) => c.desk)).size === 3, 'gestures reached the wrong desks');
  });

  await run('a soundscape hears only the gestures it declares, and the rest take no budget', () => {
    const { soundscape, calls } = fakeSoundscape({ gestures: ['start:*', 'end:run'] });
    const room = createRoom({ ctx: offline(1), soundscape, soundscapeId: '@test/fake', acquire: noLease });
    room.apply({ type: 'gesture', desk: 'a', t: 0, kind: 'end:read', detail: { ok: true, long: false } }, 1);
    room.apply({ type: 'gesture', desk: 'b', t: 0, kind: 'start:edit' }, 1.1);
    const played = callsTo(calls, 'gesture').map((c) => c.kind);
    assert(JSON.stringify(played) === JSON.stringify(['start:edit']), `expected only start:edit, got ${played.join(', ')}`);
  });

  await run('signals are staggered, never dropped', () => {
    const { soundscape, calls } = fakeSoundscape();
    const room = createRoom({ ctx: offline(1), soundscape, soundscapeId: '@test/fake', acquire: noLease });
    room.apply({ type: 'signal', desk: 'a', t: 0, kind: 'failed' }, 1);
    room.apply({ type: 'signal', desk: 'b', t: 0, kind: 'done' }, 1.2);
    room.apply({ type: 'signal', desk: 'c', t: 0, kind: 'answered' }, 1.3);
    const at = Object.fromEntries(callsTo(calls, 'signal').map((c) => [c.kind, c.when]));
    assert(at.failed === 1, `failed should play when asked, played at ${at.failed}`);
    assert(Math.abs(at.done - 4.2) < 1e-9, `done should wait out failed's 3.2 s, played at ${at.done}`);
    assert(at.answered === 1.3, `answered is not staggered, played at ${at.answered}`);
  });

  await run('texture ducks under a signal and comes back', async () => {
    const ctx = offline(8);
    const { soundscape } = fakeSoundscape({ tone: 0.1 });
    const room = createRoom({ ctx, soundscape, soundscapeId: '@test/fake', acquire: noLease });
    room.apply({ type: 'state', desk: 'a', t: 0, state: 'writing', prev: 'idle' }, 0);
    room.apply({ type: 'signal', desk: 'a', t: 0, kind: 'failed' }, 1);
    room.advance(8);
    const buf = await ctx.startRendering();
    const before = rmsDb(buf, 0.5, 0.95);
    const under = rmsDb(buf, 2, 4.5);
    const after = rmsDb(buf, 7.2, 8);
    assert(before > -40, `texture inaudible before the signal (${before.toFixed(1)} dB)`);
    assert(before - under >= 8, `failed should duck texture about 10 dB, ducked ${(before - under).toFixed(1)} dB`);
    assert(before - after < 1.5, `texture did not come back (${(before - after).toFixed(1)} dB down)`);
  });

  await run('restore takes up states with no cue', () => {
    const { soundscape, calls } = fakeSoundscape();
    const room = createRoom({ ctx: offline(1), soundscape, soundscapeId: '@test/fake', acquire: noLease });
    room.restore([
      { desk: 'a', state: 'waiting', detail: 'question', busyness: 0.5, strain: 0 },
      { desk: 'b', state: 'edit', busyness: 0.2, strain: 1 },
    ], 0.5);
    const fns = [...new Set(calls.map((c) => c.fn))].sort();
    assert(JSON.stringify(fns) === JSON.stringify(['createPerformer', 'restore', 'roomChanged']),
      `restore made calls beyond restore: ${fns.join(', ')}`);
    const facts = /** @type {{working: number, waiting: number}} */ (callsTo(calls, 'roomChanged').at(-1)?.args?.[0]);
    // A desk waiting on someone is not working: the bed and the crowd follow work only.
    assert(facts?.working === 1 && facts?.waiting === 1, `room counts after restore: ${JSON.stringify(facts)}`);
  });

  await run('a soundscape that keeps throwing is switched off; the chime path still plays', async () => {
    const ctx = offline(3);
    const { soundscape, calls } = fakeSoundscape({ tone: 0.2, throwOn: 'gesture' });
    /** @type {string[]} */
    const reported = [];
    let released = 0;
    const room = createRoom({
      ctx, soundscape, soundscapeId: '@test/fake', acquire: () => () => { released++; },
      report: (source) => { reported.push(source); },
    });
    room.apply({ type: 'state', desk: 'a', t: 0, state: 'run', prev: 'idle' }, 0);
    for (const when of [0.1, 0.6, 1.1, 1.6]) room.apply({ type: 'gesture', desk: 'a', t: 0, kind: 'start:run' }, when);
    room.apply({ type: 'signal', desk: 'a', t: 0, kind: 'done' }, 1.7);
    assert(room.disabled, 'room still running the soundscape after three faults');
    assert(callsTo(calls, 'gesture').length === 3, `soundscape called after it was switched off (${callsTo(calls, 'gesture').length} gestures)`);
    assert(callsTo(calls, 'signal').length === 0, 'a signal reached a switched-off soundscape');
    assert(reported.filter((s) => s === 'soundscape:@test/fake').length === 3, `faults reported: ${reported.join(', ')}`);
    assert(reported.filter((s) => s === 'sonic').length === 1, 'switching the soundscape off was not reported once as sonic');
    assert(released === 1, `the engine lease was released ${released} times`);
    // The attention chime goes straight to the context, beside the room.
    const chime = ctx.createOscillator();
    chime.connect(ctx.destination);
    chime.start(2);
    const buf = await ctx.startRendering();
    assert(rmsDb(buf, 0.2, 1.8) < -80, `room still audible after being switched off (${rmsDb(buf, 0.2, 1.8).toFixed(1)} dB)`);
    assert(rmsDb(buf, 2.2, 2.8) > -10, 'the chime did not play');
  });

  await run('desks sit in sidebar order, each sub-thread beside its conversation', () => {
    const pans = placeDesks(['b', 'a/t1', 'z', 'a', 'b/t2', 'y'], ['a', 'b', 'gone']);
    const left = [...pans.entries()].sort((x, y) => x[1] - y[1]).map(([id]) => id).join(' ');
    assert(left === 'a a/t1 b b/t2 z y', `left to right: ${left}`);
    assert(pans.get('a') === -0.6 && pans.get('y') === 0.6, `ends: ${pans.get('a')}, ${pans.get('y')}`);
    assert(placeDesks(['only'], []).get('only') === 0, 'a lone desk is not centred');
    const room = createRoom({ ctx: offline(1), soundscape: fakeSoundscape().soundscape, soundscapeId: 'fake', acquire: noLease });
    room.addDesk('b');
    room.addDesk('a');
    room.arrange(['a', 'b']);
    room.dispose();
  });

  return { passed, failed, errors };
}
