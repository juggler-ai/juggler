//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * What is particular to the Machine room; what every soundscape must do is
 * checked by its conformance suite. Each of these fails silently: a bed that
 * keeps its hum while someone waits still sounds like a computer room, two
 * calls that sound alike still sound, and a front panel bleeping out of key
 * still bleeps (it only clashes once several desks play). Each case renders
 * the soundscape offline through a stand-in host and measures the pitches it
 * is after.
 * @module extensions/juggler-core/machine-room-soundscape-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { makeRng } from '../../../js/services/sonic/rng.js';
import { NO_SAMPLES } from '../../../sdk/soundscape.js';
import { mtof, pcOf, KEY_PC, SCALES, RECALL_EVERY } from '../../../sdk/soundscape-kit.js';
import MachineRoomSoundscape from '../sounds/machine-room-soundscape.js';

/**
 * The ensemble on a stand-in host: its bed on channel 0, one desk's signal bus
 * on 1 and its texture bus on 2.
 * @param {number} seconds - Render length.
 * @param {number} rate - Sample rate.
 * @param {{ parentSeed?: string, depth?: number }} [relation] - The desk's parent, for a sub-thread.
 * @returns {{ ensemble: import('juggler/soundscape').SoundEnsemble, desk: import('juggler/soundscape').SoundPerformer, render: () => Promise<Float32Array[]> }} The stage.
 */
function stage(seconds, rate, relation = {}) {
  const ctx = new window.OfflineAudioContext(3, Math.ceil(rate * seconds), rate);
  const merger = ctx.createChannelMerger(3);
  merger.connect(ctx.destination);
  const [bed, signal, texture] = [0, 1, 2].map((ch) => {
    const g = ctx.createGain();
    g.connect(merger, 0, ch);
    return g;
  });
  const quiet = ctx.createGain();
  quiet.gain.value = 0;
  quiet.connect(merger, 0, 1);
  const ensemble = new MachineRoomSoundscape().createEnsemble({ ctx, bed: /** @type {GainNode} */ (bed), rng: (s) => makeRng(s), log: () => {}, samples: NO_SAMPLES });
  const desk = ensemble.createPerformer('machine-room-test', {
    buses: { texture: /** @type {GainNode} */ (texture), gesture: quiet, signal: /** @type {GainNode} */ (signal) },
    depth: relation.depth ?? 0, parentSeed: relation.parentSeed,
  });
  return {
    ensemble, desk,
    async render() {
      const buf = await ctx.startRendering();
      return [0, 1, 2].map((ch) => buf.getChannelData(ch));
    },
  };
}

/**
 * How strongly `d` sounds `hz` between two times (one DFT bin, per second).
 * @param {Float32Array} d
 * @param {number} rate
 * @param {number} hz
 * @param {number} from
 * @param {number} to
 * @returns {number} The magnitude.
 */
function strength(d, rate, hz, from, to) {
  let re = 0;
  let im = 0;
  const lo = Math.floor(from * rate);
  const hi = Math.min(d.length, Math.floor(to * rate));
  for (let i = lo; i < hi; i++) {
    const w = (2 * Math.PI * hz * i) / rate;
    re += (d[i] ?? 0) * Math.cos(w);
    im += (d[i] ?? 0) * Math.sin(w);
  }
  return Math.hypot(re, im) / Math.max(1, hi - lo);
}

/**
 * @param {Float32Array} d
 * @param {number} rate
 * @param {number} from
 * @param {number} to
 * @returns {number} The RMS between two times.
 */
function rms(d, rate, from, to) {
  let sum = 0;
  const lo = Math.floor(from * rate);
  const hi = Math.min(d.length, Math.floor(to * rate));
  for (let i = lo; i < hi; i++) sum += (d[i] ?? 0) ** 2;
  return Math.sqrt(sum / Math.max(1, hi - lo));
}

/**
 * `d` through a fourth-order highpass at `hz` (two RBJ biquads), so what is
 * left of the bed is its fans, the hum far under them.
 * @param {Float32Array} d
 * @param {number} rate
 * @param {number} hz
 * @returns {Float32Array} The filtered samples.
 */
function highpass(d, rate, hz) {
  const w = (2 * Math.PI * hz) / rate;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const [b0, b1, b2] = [(1 + cos) / 2 / a0, -(1 + cos) / a0, (1 + cos) / 2 / a0];
  const [a1, a2] = [(-2 * cos) / a0, (1 - alpha) / a0];
  let x = d;
  for (let pass = 0; pass < 2; pass++) {
    const y = new Float32Array(x.length);
    let [x1, x2, y1, y2] = [0, 0, 0, 0];
    for (let i = 0; i < x.length; i++) {
      const x0 = x[i] ?? 0;
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      y[i] = y0;
      [x2, x1, y2, y1] = [x1, x0, y1, y0];
    }
    x = y;
  }
  return x;
}

/**
 * @param {Float32Array} d
 * @param {number} rate
 * @param {Record<string, number>} candidates - Name → Hz.
 * @param {number} from
 * @param {number} to
 * @returns {string} The candidate sounding loudest.
 */
function loudest(d, rate, candidates, from, to) {
  let best = '';
  let most = -1;
  for (const [name, hz] of Object.entries(candidates)) {
    const s = strength(d, rate, hz, from, to);
    if (s > most) {
      most = s;
      best = name;
    }
  }
  return best;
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
   * @param {() => Promise<void>} fn
   * @returns {Promise<void>} When the case is done.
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

  await Promise.all([
    run('the bed grows with the desks working, and thins to its fans while anyone waits', async () => {
      const rate = 4000;
      const st = stage(32, rate);
      /** @type {[number, number, number][]} when, working, waiting */
      const script = [[0, 1, 0], [8, 3, 0], [16, 3, 1], [24, 3, 0]];
      for (const [when, working, waiting] of script) {
        st.ensemble.roomChanged({ working, waiting }, when);
        st.ensemble.advance(when + 8);
      }
      const [bed = new Float32Array()] = await st.render();
      // The hum is A2 (and E3); the fans are noise, spread thin across any one bin.
      const hum = script.map(([when]) => strength(bed, rate, mtof(45), when + 4, when + 8));
      const fans = highpass(bed, rate, 500);
      const level = script.map(([when]) => rms(fans, rate, when + 4, when + 8));
      const [one = 0, three = 0, waiting = 0, after = 0] = hum;
      assert(waiting < one * 0.1 && waiting < three * 0.1 && after > three * 0.5,
        `hum at ${hum.map((h) => (20 * Math.log10(h + 1e-12)).toFixed(1)).join(', ')} dB (1 desk, 3, 3 with one waiting, 3): it must drop out only while one waits`);
      const [l1 = 0, l3 = 0, lw = 0] = level;
      assert(l3 > l1 * 1.12, `the fans did not grow from one desk working to three (${l1.toFixed(4)} → ${l3.toFixed(4)})`);
      assert(lw > l1 * 0.5, `the fans did not stay while one waits (${lw.toFixed(4)}, against ${l1.toFixed(4)} for one desk)`);
    }),

    run('a question and an approval call differently, and their recalls keep to them', async () => {
      const rate = 4000;
      /** @type {Record<string, string>} */
      const heard = {};
      // The terminal bell rings D6; the attention chime ends on A5.
      const pitches = { bell: mtof(86), chime: mtof(81) };
      for (const kind of ['question', 'approval']) {
        const st = stage(RECALL_EVERY + 4, rate);
        st.desk.setState('waiting', 1, { prev: 'writing', detail: kind });
        st.desk.signal('call', 1, kind);
        st.ensemble.advance(RECALL_EVERY + 4);
        const [, sig = new Float32Array()] = await st.render();
        heard[kind] = `${loudest(sig, rate, pitches, 1, 2.5)}/${loudest(sig, rate, pitches, 1 + RECALL_EVERY, 2.5 + RECALL_EVERY)}`;
      }
      assert(heard.question === 'bell/bell' && heard.approval === 'chime/chime', `call/recall heard as ${JSON.stringify(heard)}`);
    }),

    run('the front panel bleeps in the shared key, and a sub-thread bleeps its parent\'s pattern an octave up', async () => {
      const rate = 8000;
      const pentatonic = SCALES.pentatonic.map((i) => pcOf(KEY_PC + i));
      /**
       * @param {{ parentSeed?: string, depth?: number }} relation
       * @returns {Promise<number[]>} The notes (MIDI) the panel sounds strongly while thinking.
       */
      const panel = async (relation) => {
        const st = stage(16, rate, relation);
        st.ensemble.roomChanged({ working: 1, waiting: 0 }, 0);
        st.desk.setLevels(1, 0, 0);
        st.desk.setState('thinking', 0.5, { prev: 'idle' });
        st.ensemble.advance(16);
        const [, , tex = new Float32Array()] = await st.render();
        const midis = Array.from({ length: 96 - 55 + 1 }, (_, i) => 55 + i);
        const s = midis.map((m) => strength(tex, rate, mtof(m), 0, 16));
        const most = Math.max(...s);
        return midis.filter((_, i) => (s[i] ?? 0) > most * 0.4);
      };
      const parent = await panel({});
      const child = await panel({ parentSeed: 'machine-room-test', depth: 1 });
      const off = [...parent, ...child].filter((m) => !pentatonic.includes(pcOf(m)));
      assert(parent.length >= 2 && child.length >= 2, `the panel sounded ${parent.length} note(s) strongly (${parent.join(', ')}), the sub-thread's ${child.length} (${child.join(', ')})`);
      assert(off.length === 0, `bleeps out of key: ${off.join(', ')} (parent ${parent.join(', ')}; sub-thread ${child.join(', ')})`);
      assert(child.every((m) => parent.includes(m - 12)), `the sub-thread bleeped ${child.join(', ')}; its parent ${parent.join(', ')}`);
    }),
  ]);

  return { passed, failed, errors };
}
