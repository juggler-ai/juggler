//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * What is particular to Quiet; what every soundscape must do is checked by
 * its conformance suite. Each of these fails silently: a work sound that
 * creeps up from a tick to a texture still passes conformance, a frustration
 * cue repeated on every failure still sounds, and two calls that sound alike
 * still call. Each case renders the soundscape offline through a stand-in
 * host and measures what it is after.
 * @module extensions/juggler-core/quiet-soundscape-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { makeRng } from '../../../js/services/sonic/rng.js';
import { NO_SAMPLES } from '../../../sdk/soundscape.js';
import { mtof, pcOf, KEY_PC, SCALES, RECALL_EVERY, LEVELS, MAX_HZ } from '../../../sdk/soundscape-kit.js';
import QuietSoundscape, { quietPersona } from '../sounds/quiet-soundscape.js';

/**
 * The ensemble on a stand-in host: its bed on channel 0, one desk's signal
 * bus on 1, its texture bus on 2 and its gesture bus on 3.
 * @param {number} seconds - Render length.
 * @param {number} rate - Sample rate.
 * @returns {{ ensemble: import('juggler/soundscape').SoundEnsemble, desk: import('juggler/soundscape').SoundPerformer, render: () => Promise<Float32Array[]> }} The stage.
 */
function stage(seconds, rate) {
  const ctx = new window.OfflineAudioContext(4, Math.ceil(rate * seconds), rate);
  const merger = ctx.createChannelMerger(4);
  merger.connect(ctx.destination);
  const [bed, signal, texture, gesture] = [0, 1, 2, 3].map((ch) => {
    const g = ctx.createGain();
    g.connect(merger, 0, ch);
    return g;
  });
  const ensemble = new QuietSoundscape().createEnsemble({ ctx, bed: /** @type {GainNode} */ (bed), rng: (s) => makeRng(s), log: () => {}, samples: NO_SAMPLES });
  const desk = ensemble.createPerformer('quiet-test', {
    buses: { texture: /** @type {GainNode} */ (texture), gesture: /** @type {GainNode} */ (gesture), signal: /** @type {GainNode} */ (signal) },
    depth: 0,
  });
  return {
    ensemble, desk,
    async render() {
      const buf = await ctx.startRendering();
      return [0, 1, 2, 3].map((ch) => buf.getChannelData(ch));
    },
  };
}

/**
 * @param {Float32Array} d
 * @param {number} rate
 * @param {number} from
 * @param {number} to
 * @returns {number} The peak between two times, in dBFS.
 */
function peakDb(d, rate, from, to) {
  let p = 0;
  for (let i = Math.max(0, Math.floor(from * rate)); i < Math.min(d.length, Math.floor(to * rate)); i++) p = Math.max(p, Math.abs(d[i] ?? 0));
  return 20 * Math.log10(p + 1e-20);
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
    run('while thinking and writing only the soft tick plays, every six to eight seconds, at colour level', async () => {
      const rate = 8000;
      const seconds = 32;
      const st = stage(seconds, rate);
      st.ensemble.roomChanged({ working: 3, waiting: 0 }, 0);
      st.desk.setLevels(1, 0, 0);
      st.desk.setState('thinking', 0.5, { prev: 'idle' });
      st.ensemble.advance(16);
      st.desk.setState('writing', 16, { prev: 'thinking' });
      st.ensemble.advance(seconds);
      const [bed = new Float32Array(), sig = new Float32Array(), tex = new Float32Array(), gest = new Float32Array()] = await st.render();
      const others = Math.max(peakDb(bed, rate, 0, seconds), peakDb(sig, rate, 0, seconds), peakDb(gest, rate, 0, seconds));
      assert(others < -90, `the bed, signal or gesture bus sounded at ${others.toFixed(1)} dBFS`);
      const loud = peakDb(tex, rate, 0, seconds);
      assert(loud <= LEVELS.colour + 1, `the ticks peaked at ${loud.toFixed(1)} dBFS, over colour level (${LEVELS.colour})`);
      // Onsets, and how much of the time anything sounds at all.
      /** @type {number[]} */
      const onsets = [];
      let sounding = 0;
      let was = false;
      const step = 0.05;
      for (let t = 0; t < seconds; t += step) {
        const on = peakDb(tex, rate, t, t + step) > -50;
        if (on) sounding++;
        if (on && !was) onsets.push(t);
        was = on;
      }
      const gaps = onsets.slice(1).map((t, i) => t - (onsets[i] ?? 0));
      const share = (sounding * step) / seconds;
      assert(onsets.length >= 4 && gaps.every((g) => g > 5 && g < 8.2), `ticks at ${onsets.map((t) => t.toFixed(2)).join(', ')} s`);
      assert(share < 0.08, `something sounded ${(share * 100).toFixed(1)}% of the time: more than ticks`);
    }),

    run('frustration sounds once per crossing of the strain threshold, not on every repeat', async () => {
      const rate = 4000;
      const st = stage(32, rate);
      st.desk.setState('run', 0.5, { prev: 'thinking' });
      st.desk.setLevels(0.5, 3, 1);
      st.desk.signal('frustrated', 1, { strain: 3 });
      st.ensemble.advance(10);
      st.desk.setLevels(0.5, 3.5, 10);
      st.desk.signal('frustrated', 11, { strain: 3.5 });
      st.ensemble.advance(20);
      st.desk.setLevels(0.5, 0.5, 20);
      st.desk.setLevels(0.5, 3, 21);
      st.desk.signal('frustrated', 21, { strain: 3 });
      st.ensemble.advance(32);
      const [, sig = new Float32Array()] = await st.render();
      const [first, repeat, again] = [1, 11, 21].map((t) => peakDb(sig, rate, t, t + 1.5));
      const levels = `first ${first?.toFixed(1)}, repeat ${repeat?.toFixed(1)}, after easing ${again?.toFixed(1)} dBFS`;
      assert((first ?? -Infinity) > -30 && (again ?? -Infinity) > -30, `frustration did not sound on a crossing (${levels})`);
      assert((repeat ?? 0) < -60, `frustration sounded again while strain stayed high (${levels})`);
    }),

    run('a question and an approval call differently, and their recalls keep to them', async () => {
      const rate = 4000;
      /** @type {Record<string, string>} */
      const heard = {};
      // The question rises from E5; the approval knocks on D5.
      const pitches = { rise: mtof(76), knock: mtof(74) };
      /**
       * @param {Float32Array} d
       * @param {number} from
       * @returns {string} Which call's note sounds louder in the 2 s from `from`.
       */
      const which = (d, from) => (strength(d, rate, pitches.rise, from, from + 2) > strength(d, rate, pitches.knock, from, from + 2) ? 'rise' : 'knock');
      for (const kind of ['question', 'approval']) {
        const st = stage(RECALL_EVERY + 4, rate);
        st.desk.setState('waiting', 1, { prev: 'writing', detail: kind });
        st.desk.signal('call', 1, kind);
        st.ensemble.advance(RECALL_EVERY + 4);
        const [, sig = new Float32Array()] = await st.render();
        heard[kind] = `${which(sig, 1)}/${which(sig, 1 + RECALL_EVERY)}`;
      }
      assert(heard.question === 'rise/rise' && heard.approval === 'knock/knock', `call/recall heard as ${JSON.stringify(heard)}`);
    }),

    run('a desk\'s pitch is in the shared key, and a sub-thread\'s is its parent\'s an octave up', async () => {
      const pentatonic = SCALES.pentatonic.map((i) => pcOf(KEY_PC + i));
      const rngOf = (/** @type {string} */ s) => makeRng(s);
      /** @type {string[]} */
      const wrong = [];
      const seen = new Set();
      for (let i = 0; i < 40; i++) {
        const seed = `quiet-desk-${i}`;
        const own = quietPersona(rngOf, seed, {}).pitch;
        const sub = quietPersona(rngOf, `${seed}/sub`, { parentSeed: seed, depth: 1 }).pitch;
        seen.add(own);
        if (!pentatonic.includes(pcOf(own)) || own < 57 || own > 81) wrong.push(`${seed} on ${own}`);
        if (sub !== own + 12 || mtof(sub) > MAX_HZ) wrong.push(`${seed}'s sub-thread on ${sub}, its parent on ${own}`);
      }
      assert(wrong.length === 0, wrong.join('; '));
      assert(seen.size >= 5, `40 desks took only ${seen.size} pitches: ${[...seen].join(', ')}`);
    }),
  ]);

  return { passed, failed, errors };
}
