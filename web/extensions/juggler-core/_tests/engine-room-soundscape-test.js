//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * What is particular to the Engine room; what every soundscape must do is
 * checked by its conformance suite. The engine's revs following the room, and
 * a question (sonar, A5) sounding unlike an approval (the telegraph's bell,
 * B5), its recalls included, both fail silently: an engine stuck
 * at one speed still drones, and two calls that sound alike still sound. Each
 * case renders the soundscape offline through a stand-in host and measures
 * the pitch it is after.
 * @module extensions/juggler-core/engine-room-soundscape-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { makeRng } from '../../../js/services/sonic/rng.js';
import { NO_SAMPLES } from '../../../sdk/soundscape.js';
import { mtof, RECALL_EVERY } from '../../../sdk/soundscape-kit.js';
import EngineRoomSoundscape from '../sounds/engine-room-soundscape.js';

const RATE = 4000;

/**
 * The ensemble on a stand-in host: its bed on channel 0, one desk's signal bus on 1.
 * @param {number} seconds - Render length.
 * @returns {{ ensemble: import('juggler/soundscape').SoundEnsemble, desk: import('juggler/soundscape').SoundPerformer, render: () => Promise<Float32Array[]> }} The stage.
 */
function stage(seconds) {
  const ctx = new window.OfflineAudioContext(2, Math.ceil(RATE * seconds), RATE);
  const merger = ctx.createChannelMerger(2);
  merger.connect(ctx.destination);
  const bed = ctx.createGain();
  bed.connect(merger, 0, 0);
  const signal = ctx.createGain();
  signal.connect(merger, 0, 1);
  const quiet = ctx.createGain();
  quiet.gain.value = 0;
  quiet.connect(merger, 0, 1);
  const ensemble = new EngineRoomSoundscape().createEnsemble({ ctx, bed, rng: (s) => makeRng(s), log: () => {}, samples: NO_SAMPLES });
  const desk = ensemble.createPerformer('engine-room-test', { buses: { texture: quiet, gesture: quiet, signal }, depth: 0 });
  return {
    ensemble, desk,
    async render() {
      const buf = await ctx.startRendering();
      return [buf.getChannelData(0), buf.getChannelData(1)];
    },
  };
}

/**
 * How strongly `d` sounds `hz` between two times (one DFT bin).
 * @param {Float32Array} d
 * @param {number} hz
 * @param {number} from
 * @param {number} to
 * @returns {number} The magnitude.
 */
function strength(d, hz, from, to) {
  let re = 0;
  let im = 0;
  for (let i = Math.floor(from * RATE); i < Math.min(d.length, Math.floor(to * RATE)); i++) {
    const w = (2 * Math.PI * hz * i) / RATE;
    re += (d[i] ?? 0) * Math.cos(w);
    im += (d[i] ?? 0) * Math.sin(w);
  }
  return Math.hypot(re, im);
}

/**
 * @param {Float32Array} d
 * @param {Record<string, number>} candidates - Name → Hz.
 * @param {number} from
 * @param {number} to
 * @returns {string} The candidate sounding loudest.
 */
function loudest(d, candidates, from, to) {
  let best = '';
  let most = -1;
  for (const [name, hz] of Object.entries(candidates)) {
    const s = strength(d, hz, from, to);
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
    run('the engine revs up with each desk working, and idles while anyone waits', async () => {
      const st = stage(40);
      /** @type {[number, number, number, string][]} when, working, waiting, the engine note expected once it settles */
      const script = [[0, 1, 0, 'G1'], [10, 2, 0, 'A1'], [20, 2, 1, 'D1'], [30, 2, 0, 'A1']];
      for (const [when, working, waiting] of script) {
        st.ensemble.roomChanged({ working, waiting }, when);
        st.ensemble.advance(when + 10);
      }
      const [bed = new Float32Array()] = await st.render();
      const notes = { D1: mtof(26), G1: mtof(31), A1: mtof(33) };
      const heard = script.map(([when]) => loudest(bed, notes, when + 7, when + 10));
      const wanted = script.map(([, , , note]) => note);
      assert(heard.join() === wanted.join(), `engine settled on ${heard.join(', ')}; wanted ${wanted.join(', ')} (1 desk, 2, 2 with one waiting, 2)`);
    }),

    run('a question and an approval call differently, and their recalls keep to them', async () => {
      /** @type {Record<string, string>} */
      const heard = {};
      const pitches = { sonar: mtof(81), telegraph: mtof(83) };
      for (const kind of ['question', 'approval']) {
        const st = stage(RECALL_EVERY + 4);
        st.desk.setState('waiting', 1, { prev: 'writing', detail: kind });
        st.desk.signal('call', 1, kind);
        st.ensemble.advance(RECALL_EVERY + 4);
        const [, sig = new Float32Array()] = await st.render();
        heard[kind] = `${loudest(sig, pitches, 1, 2.5)}/${loudest(sig, pitches, 1 + RECALL_EVERY, 2.5 + RECALL_EVERY)}`;
      }
      assert(heard.question === 'sonar/sonar' && heard.approval === 'telegraph/telegraph', `call/recall heard as ${JSON.stringify(heard)}`);
    }),
  ]);

  return { passed, failed, errors };
}
