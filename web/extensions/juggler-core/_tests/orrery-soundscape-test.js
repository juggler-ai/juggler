//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Orrery's own levels and figures; what every soundscape must do (liveness,
 * silence after the recalls, restore, the rules of the band) is checked for
 * all of them by unit-tests/soundscape-conformance-test.js. Orrery too loud,
 * too quiet against its own texture, or emitting a NaN is wrong in a way nobody notices until it is heard on a
 * real machine, so each case renders through the real room on an
 * OfflineAudioContext and measures the result.
 * @module extensions/juggler-core/orrery-soundscape-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { createRoom } from '../../../js/services/sonic/room.js';
import OrrerySoundscape from '../sounds/orrery-soundscape.js';

/** @typedef {import('../../../js/services/sonic/activity-model.js').ActivityOutput} ActivityOutput */
/** @typedef {[number, ActivityOutput]} Cue */

const RATE = 11025;

/**
 * Render a script of model outputs through a room playing Orrery.
 * @param {Cue[]} script - Outputs at audio times, in order.
 * @param {number} seconds - Render length.
 * @param {string} [seed] - Room seed.
 * @returns {Promise<Float32Array[]>} Both channels.
 */
async function render(script, seconds, seed = 'orrery-test') {
  const ctx = new window.OfflineAudioContext(2, Math.ceil(RATE * seconds), RATE);
  const room = createRoom({ ctx, soundscape: new OrrerySoundscape(), soundscapeId: '@juggler/core/orrery', seed, acquire: () => () => {} });
  for (const [when, out] of script) {
    room.advance(when);
    room.apply(out, when);
  }
  room.advance(seconds);
  const buf = await ctx.startRendering();
  return [buf.getChannelData(0), buf.getChannelData(1)];
}

/**
 * Peak level of both channels between two times, in dBFS.
 * @param {Float32Array[]} chans
 * @param {number} from - Seconds.
 * @param {number} to - Seconds.
 * @returns {number} Peak in dBFS.
 */
function peakDb(chans, from, to) {
  let peak = 0;
  for (const d of chans) {
    for (let i = Math.floor(from * RATE); i < Math.min(d.length, Math.floor(to * RATE)); i++) peak = Math.max(peak, Math.abs(d[i] ?? 0));
  }
  return 20 * Math.log10(peak + 1e-20);
}

/**
 * RMS level of both channels between two times, in dBFS.
 * @param {Float32Array[]} chans
 * @param {number} from - Seconds.
 * @param {number} to - Seconds.
 * @returns {number} RMS in dBFS.
 */
function rmsDb(chans, from, to) {
  let sum = 0;
  let n = 0;
  for (const d of chans) {
    for (let i = Math.floor(from * RATE); i < Math.min(d.length, Math.floor(to * RATE)); i++) {
      sum += (d[i] ?? 0) ** 2;
      n++;
    }
  }
  return 10 * Math.log10(sum / Math.max(1, n) + 1e-20);
}

/**
 * @param {Float32Array[]} chans
 * @returns {boolean} Whether every sample is a finite number.
 */
const allFinite = (chans) => chans.every((d) => d.every((x) => Number.isFinite(x)));

/**
 * @param {string} state
 * @param {string} prev
 * @param {string} [detail]
 * @returns {ActivityOutput} A state change for desk `a`.
 */
const state = (state, prev, detail) => ({ desk: 'a', t: 0, type: 'state', state, prev, ...(detail ? { detail } : {}) });

/**
 * @param {string} kind
 * @param {{ok: boolean, long: boolean}} [detail]
 * @returns {ActivityOutput} A gesture on desk `a`.
 */
const gesture = (kind, detail) => ({ desk: 'a', t: 0, type: 'gesture', kind, ...(detail ? { detail } : {}) });

/**
 * @param {string} kind
 * @param {string|{strain: number}} [detail]
 * @returns {ActivityOutput} A signal on desk `a`.
 */
const signal = (kind, detail) => ({ desk: 'a', t: 0, type: 'signal', kind, ...(detail ? { detail } : {}) });

/**
 * Twenty seconds of ordinary work, with no signals: writing, reading,
 * thinking, searching, editing, and a run that goes long.
 * @param {boolean} gestures - Whether tools sound their figures too.
 * @returns {Cue[]} The script.
 */
function workStream(gestures) {
  /** @type {(Cue|null)[]} */
  const script = [
    [0, state('writing', 'idle')],
    [0, { desk: 'a', t: 0, type: 'levels', busyness: 0.6, strain: 0 }],
    gestures ? [3, gesture('start:read')] : null,
    [3, state('read', 'writing')],
    [5.5, state('thinking', 'read')],
    gestures ? [8, gesture('start:search')] : null,
    [8, state('search', 'thinking')],
    [10.5, state('writing', 'search')],
    gestures ? [12, gesture('start:edit')] : null,
    [12, state('edit', 'writing')],
    gestures ? [14, gesture('start:run')] : null,
    [14, state('run', 'edit')],
    [16, state('long', 'run')],
    gestures ? [19, gesture('end:run', { ok: true, long: true })] : null,
    [19, state('writing', 'long')],
  ];
  return /** @type {Cue[]} */ (script.filter((cue) => cue !== null));
}

/**
 * A desk at work, then one signal at 3 s.
 * @param {string} kind
 * @param {string|{strain: number}} [detail]
 * @returns {Cue[]} The script.
 */
function signalScript(kind, detail) {
  /** @type {Cue[]} */
  const script = [
    [0, state('writing', 'idle')],
    [0, { desk: 'a', t: 0, type: 'levels', busyness: 0.6, strain: kind === 'frustrated' ? 3 : 0 }],
  ];
  if (kind === 'call') script.push([3, state('waiting', 'writing', /** @type {string} */ (detail))]);
  if (kind === 'stalled') script.push([3, state('stalled', 'writing')]);
  if (kind === 'done' || kind === 'failed' || kind === 'cancelled') script.push([3, state('idle', 'writing')]);
  script.push([3, signal(kind, detail)]);
  return script;
}

/**
 * The signals measured, with their detail. Calls and a failed turn are the
 * loudest thing the soundscape makes, and nothing may peak above the calls' cap.
 * @type {[string, string|{strain: number}|undefined][]}
 */
const SIGNALS = [
  ['call', 'question'],
  ['call', 'approval'],
  ['stalled', undefined],
  ['frustrated', { strain: 3 }],
  ['done', undefined],
  ['failed', undefined],
];

/**
 * Nothing peaks above this, in dBFS. Calls and a failed turn, the loudest
 * things in the soundscape, peak at about −5.5; the margin is for engines that round
 * differently, not for anything louder.
 */
const CALL_CAP = -4;

/** Texture peaks stay under this, in dBFS. */
const TEXTURE_CAP = -15;

/**
 * Samples further apart than this (−100 dBFS) differ. The engine's own float
 * arithmetic may differ by an ulp between renders; a seeded choice that
 * differs moves a note and lands far above it.
 */
const SAME = 1e-5;

/**
 * Render the bed alone: the desk is muted, so only the bed sounds; it plays
 * while the desk works.
 * @returns {Promise<Float32Array[]>} Both channels, 28 s of one desk running.
 */
async function renderBed() {
  const ctx = new window.OfflineAudioContext(2, Math.ceil(RATE * 28), RATE);
  const room = createRoom({ ctx, soundscape: new OrrerySoundscape(), soundscapeId: '@juggler/core/orrery', seed: 'orrery-test', acquire: () => () => {} });
  room.addDesk('a');
  room.setMute('a', true, 0);
  room.apply(state('run', 'idle'), 0);
  // In the room's steps: the harmony's clock starts at the first advance.
  for (let t = 0.5; t <= 28; t += 0.5) room.advance(t);
  const buf = await ctx.startRendering();
  return [buf.getChannelData(0), buf.getChannelData(1)];
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Counts of passed/failed cases and any error messages.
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

  // Every render is independent: all start at once and overlap on the audio
  // engine's own threads, and each case awaits only the ones it reads.
  const QUIET = -60;
  const renders = {
    texture: render(workStream(false), 20),
    work: render(workStream(true), 20),
    again: render(workStream(true), 20),
    signals: SIGNALS.map(([kind, detail]) => render(signalScript(kind, detail), 7)),
    wait: render([[1, state('waiting', 'idle', 'approval')], [1, signal('waiting', 'approval')], [1, signal('call', 'approval')]], 30),
    stall: render([[1, state('stalled', 'idle')], [1, signal('stalled')]], 14),
    bed: renderBed(),
  };
  // A rejected render is reported by the case that reads it.
  for (const p of [renders.texture, renders.work, renders.again, ...renders.signals, renders.wait, renders.stall, renders.bed]) p.catch(() => {});

  const texture = await renders.texture;
  const textureRms = rmsDb(texture, 1, 19);

  await run('texture is audible, finite, and under its cap', () => {
    assert(allFinite(texture), 'rendered a non-finite sample');
    const peak = peakDb(texture, 0, 20);
    assert(textureRms > -50, `texture is inaudible (${textureRms.toFixed(1)} dB RMS)`);
    assert(peak <= TEXTURE_CAP, `texture peaks at ${peak.toFixed(1)} dBFS, over its ${TEXTURE_CAP} dBFS cap`);
  });

  const work = await renders.work;

  await run('gestures stay under the calls\' cap', () => {
    assert(allFinite(work), 'rendered a non-finite sample');
    const peak = peakDb(work, 0, 20);
    assert(peak <= CALL_CAP, `gestures peak at ${peak.toFixed(1)} dBFS, over the ${CALL_CAP} dBFS cap`);
  });

  await run('the same seed renders the same performance', async () => {
    const again = await renders.again;
    let first = -1;
    let most = 0;
    work.forEach((d, ch) => d.forEach((x, i) => {
      const diff = Math.abs(x - (again[ch]?.[i] ?? 0));
      if (diff > SAME && first < 0) first = i;
      most = Math.max(most, diff);
    }));
    assert(first < 0, `two renders of one script with one seed differ from ${(first / RATE).toFixed(3)} s, by up to ${most}`);
  });

  for (const [i, [kind, detail]] of SIGNALS.entries()) {
    const label = typeof detail === 'string' ? `${kind} (${detail})` : kind;
    await run(`${label} stands clear of texture and under its cap`, async () => {
      const chans = await /** @type {Promise<Float32Array[]>} */ (renders.signals[i]);
      assert(allFinite(chans), 'rendered a non-finite sample');
      const peak = peakDb(chans, 3, 7);
      const level = rmsDb(chans, 3, 4.5);
      assert(peak <= CALL_CAP, `peaks at ${peak.toFixed(1)} dBFS, over the ${CALL_CAP} dBFS cap`);
      assert(level - textureRms >= 6,
        `only ${(level - textureRms).toFixed(1)} dB above texture (${level.toFixed(1)} vs ${textureRms.toFixed(1)} dB RMS)`);
    });
  }

  // Nothing in the soundscape holds on while a state does: a wait, a stall or a long
  // stretch of work can last an hour, and a tone held that long is a drone the
  // ear tires of in seconds. Each is measured where a held tone would still be
  // sounding, well past any cue's tail.

  // The hang under a call fades long before the first recall.
  await run('a wait calls, then falls quiet before its recall', async () => {
    const chans = await renders.wait;
    const level = rmsDb(chans, 20, 30);
    assert(level < QUIET, `still sounding 20 s into a wait (${level.toFixed(1)} dB RMS)`);
  });

  // The stall's drone fades before its first reminder (12 s on): measured in
  // the stretch between the two, where a drone left holding would still sound.
  await run('a stall\'s drone fades before the next mark', async () => {
    const chans = await renders.stall;
    const level = rmsDb(chans, 11.6, 12.9);
    assert(level < QUIET, `still sounding 10.6 s into a stall (${level.toFixed(1)} dB RMS)`);
  });

  await run('the bed swells with a chord and fades, not held for the whole of it', async () => {
    const chans = await renders.bed;
    const early = rmsDb(chans, 2, 8);
    const level = rmsDb(chans, 22, 28);
    assert(early > -70, `the bed never sounded (${early.toFixed(1)} dB RMS)`);
    assert(level < QUIET, `the bed is still sounding 22 s into one chord (${level.toFixed(1)} dB RMS)`);
  });

  return { passed, failed, errors };
}
