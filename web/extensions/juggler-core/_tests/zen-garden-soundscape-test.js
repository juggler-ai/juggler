//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * What is particular to the Zen garden; what every soundscape must do is
 * checked by its conformance suite. Each of these fails silently: a stream
 * that keeps running full while someone waits still sounds like a garden, two
 * calls that sound alike still sound, and a chime out of key still rings (it
 * only clashes once several desks play). Each case renders the soundscape
 * offline through a stand-in host and measures what it is after.
 * @module extensions/juggler-core/zen-garden-soundscape-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { makeRng } from '../../../js/services/sonic/rng.js';
import { NO_SAMPLES } from '../../../sdk/soundscape.js';
import { mtof, pcOf, KEY_PC, SCALES, RECALL_EVERY } from '../../../sdk/soundscape-kit.js';
import ZenGardenSoundscape from '../sounds/zen-garden-soundscape.js';
import { gardenPersona } from '../sounds/zen-garden/performer.js';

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
  const ensemble = new ZenGardenSoundscape().createEnsemble({ ctx, bed: /** @type {GainNode} */ (bed), rng: (s) => makeRng(s), log: () => {}, samples: NO_SAMPLES });
  const desk = ensemble.createPerformer('zen-garden-test', {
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
    run('the stream fills as more desks work, thins to a trickle while anyone waits, and fills again', async () => {
      // The stream surges at random, the same way in every render that starts
      // it at the same time, so each room is compared with another over the
      // same stretch rather than with itself at another time.
      const rate = 4000;
      /**
       * @param {[number, number, number][]} script - when, working, waiting.
       * @returns {Promise<Float32Array>} The bed.
       */
      const bedOf = async (script) => {
        const st = stage(20, rate);
        for (const [when, working, waiting] of script) {
          st.ensemble.advance(when);
          st.ensemble.roomChanged({ working, waiting }, when);
        }
        st.ensemble.advance(20);
        const [bed = new Float32Array()] = await st.render();
        return bed;
      };
      const [one, three, waits, answered] = await Promise.all([
        bedOf([[0, 1, 0]]),
        bedOf([[0, 3, 0]]),
        bedOf([[0, 3, 1]]),
        bedOf([[0, 3, 1], [8, 3, 0]]),
      ]);
      const [l1 = 0, l3 = 0, lw = 0] = [one, three, waits].map((d) => rms(d ?? new Float32Array(), rate, 4, 8));
      const back = rms(answered, rate, 14, 20);
      const full = rms(three, rate, 14, 20);
      const levels = `one desk ${l1.toFixed(4)}, three ${l3.toFixed(4)}, three with one waiting ${lw.toFixed(4)}`;
      assert(l3 > l1 * 1.12, `the stream did not fill from one desk working to three (${levels})`);
      assert(lw < l1 * 0.6 && lw > 0, `the stream did not thin to a trickle while one waits (${levels})`);
      assert(back > full * 0.85, `the stream did not fill again once answered (${back.toFixed(4)}, against ${full.toFixed(4)} never waiting)`);
    }),

    run('a question and an approval call differently, and their recalls keep to them', async () => {
      const rate = 4000;
      /** @type {Record<string, string>} */
      const heard = {};
      // The question's chime is left on E5; the rin rings D5.
      const pitches = { chime: mtof(76), rin: mtof(74) };
      for (const kind of ['question', 'approval']) {
        const st = stage(RECALL_EVERY + 5, rate);
        st.desk.setState('waiting', 1, { prev: 'writing', detail: kind });
        st.desk.signal('call', 1, kind);
        st.ensemble.advance(RECALL_EVERY + 5);
        const [, sig = new Float32Array()] = await st.render();
        heard[kind] = `${loudest(sig, rate, pitches, 1, 3.5)}/${loudest(sig, rate, pitches, 1 + RECALL_EVERY, 3.5 + RECALL_EVERY)}`;
      }
      assert(heard.question === 'chime/chime' && heard.approval === 'rin/rin', `call/recall heard as ${JSON.stringify(heard)}`);
    }),

    run('the chimes ring their own notes in the shared key, and a sub-thread\'s are its parent\'s an octave up', async () => {
      const rate = 8000;
      const pentatonic = SCALES.pentatonic.map((i) => pcOf(KEY_PC + i));
      /**
       * @param {{ parentSeed?: string, depth?: number }} relation
       * @returns {Promise<number[]>} The notes (MIDI) the chime sounds strongly while writing.
       */
      const chimes = async (relation) => {
        const st = stage(16, rate, relation);
        st.desk.setLevels(1, 0, 0);
        st.desk.setState('writing', 0.5, { prev: 'idle' });
        st.ensemble.advance(16);
        const [, , tex = new Float32Array()] = await st.render();
        const midis = Array.from({ length: 96 - 55 + 1 }, (_, i) => 55 + i);
        const s = midis.map((m) => strength(tex, rate, mtof(m), 0, 16));
        const most = Math.max(...s);
        return midis.filter((_, i) => (s[i] ?? 0) > most * 0.4);
      };
      const [parent, child] = await Promise.all([chimes({}), chimes({ parentSeed: 'zen-garden-test', depth: 1 })]);
      const off = [...parent, ...child].filter((m) => !pentatonic.includes(pcOf(m)));
      // What each rang is its own register; the sub-thread's register is its parent's, raised.
      const own = gardenPersona((s) => makeRng(s), 'zen-garden-test', {}).chimes;
      const sub = gardenPersona((s) => makeRng(s), 'zen-garden-test', { parentSeed: 'zen-garden-test', depth: 1 }).chimes;
      assert(parent.length >= 2 && child.length >= 2, `the chime sounded ${parent.length} note(s) strongly (${parent.join(', ')}), the sub-thread's ${child.length} (${child.join(', ')})`);
      assert(off.length === 0, `chimes out of key: ${off.join(', ')} (parent ${parent.join(', ')}; sub-thread ${child.join(', ')})`);
      assert(parent.every((m) => own.includes(m)) && child.every((m) => sub.includes(m)),
        `rang ${parent.join(', ')} from ${own.join(', ')}; the sub-thread ${child.join(', ')} from ${sub.join(', ')}`);
      assert(sub.length >= 3 && sub.every((m) => own.includes(m - 12)), `the sub-thread's notes ${sub.join(', ')} are not its parent's ${own.join(', ')} an octave up`);
    }),
  ]);

  return { passed, failed, errors };
}
