//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { hold, makeRoom, dbToGain, routeInto, midiAtOrAbove, rootPc, CHORDS } from 'juggler/soundscape-kit';
import { createConductor } from './harmony.js';
import { createPerformer, DB } from './performer.js';

/**
 * Orrery's room-wide half: the harmony every desk plays in, the bed under
 * them, and how dense texture gets as desks join. Waiting anywhere suspends
 * the harmony (and the bed) until nobody waits.
 * @module extensions/juggler-core/sounds/orrery/ensemble
 */

/** Seconds from a chord's arrival until its bed starts to fade. */
const BED_SWELL = 8;
/** Seconds the bed takes to fade. */
const BED_FADE = 6;

/** Relative levels of the bed's voices. */
const BED_MIX = Object.freeze({ root: 1, fifth: 0.7, third: 0.5, fourth: 0.5, ninth: 0.28 });

/**
 * @typedef {object} Bed
 * @property {(id: import('./harmony.js').ChordId, at: number) => void} chord - Move to a chord.
 * @property {(on: boolean, at: number) => void} setSuspended - Swap the third for a fourth, or back.
 * @property {() => void} dispose - Stop now.
 */

/**
 * The harmonic bed: a dark, slow chord that swells in as each chord arrives and
 * fades {@link BED_SWELL} seconds later, so it marks the harmony moving rather
 * than droning under it. The room lets it through only while anyone works, and
 * ducks it under signals.
 * @param {import('./performer.js').OrreryShared} shared - What the desks share.
 * @param {AudioNode} input - The room's bed input.
 * @returns {Bed} The bed.
 */
function createBed(shared, input) {
  const { ctx } = shared;
  const route = routeInto(input, shared.hall);
  /** @type {Record<keyof typeof BED_MIX, import('juggler/soundscape-kit').HeldTone>|null} */
  let voices = null;
  const lvl = dbToGain(DB.bed);
  let suspended = false;
  /** When the current chord's voices fade; level changes after that are moot. */
  let fadeAt = -Infinity;

  return {
    chord(id, at) {
      const chord = CHORDS[id];
      const base = midiAtOrAbove(rootPc(chord), 38);
      if (voices) for (const v of Object.values(voices)) v.release(at, 7);
      /**
       * @param {number} m
       * @param {number} w
       * @param {Partial<import('juggler/soundscape-kit').HoldOptions>} [extra]
       * @returns {import('juggler/soundscape-kit').HeldTone} The voice.
       */
      const mk = (m, w, extra = {}) => hold(ctx, route, {
        when: at, midis: [m], level: lvl * w, attack: 4, wave: 'sawtooth', detuneCents: 7, lowpass: 480, wet: 1, ...extra,
      });
      voices = {
        root: mk(base, BED_MIX.root, { breathe: { rate: 0.05, depth: 0.3 } }),
        fifth: mk(base + 7, BED_MIX.fifth),
        third: mk(base + 12 + chord.third, suspended ? 0 : BED_MIX.third),
        fourth: mk(base + 17, suspended ? BED_MIX.fourth : 0),
        ninth: mk(base + 14, BED_MIX.ninth, { lowpass: 700 }),
      };
      fadeAt = at + BED_SWELL;
      for (const v of Object.values(voices)) v.release(fadeAt, BED_FADE);
    },
    setSuspended(on, at) {
      if (on === suspended) return;
      suspended = on;
      if (!voices || at >= fadeAt) return;
      voices.third.level(on ? 0 : lvl * BED_MIX.third, at, 1.2);
      voices.fourth.level(on ? lvl * BED_MIX.fourth : 0, at, 1.2);
    },
    dispose() {
      if (voices) for (const v of Object.values(voices)) v.stop();
      voices = null;
      route.dispose();
    },
  };
}

/**
 * Create Orrery's ensemble for one room.
 * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers.
 * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
 */
export function createOrreryEnsemble(host) {
  const { ctx } = host;
  let working = 0;
  let begun = false;
  let disposed = false;
  /** @type {import('./performer.js').OrreryShared} */
  const shared = {
    ctx,
    conductor: createConductor(host.rng('orrery:harmony')),
    hall: makeRoom(ctx, { size: 3.4, decay: 0.9, rng: host.rng('orrery:hall') }),
    rng: host.rng,
    log: host.log,
    // Texture notes per second scale down as desks join.
    density: () => (working <= 1 ? 1 : 1 / (1 + 0.22 * (working - 1))),
  };
  const bed = createBed(shared, host.bed);
  shared.conductor.onChord((id, at) => bed.chord(id, at));
  /** @type {Set<import('./performer.js').OrreryPerformer>} */
  const performers = new Set();

  return {
    createPerformer(seed, options) {
      /** @type {import('./performer.js').OrreryPerformer} */
      const perf = createPerformer(shared, seed, options, () => { performers.delete(perf); });
      performers.add(perf);
      return perf.api;
    },
    advance(until) {
      if (disposed) return;
      if (!begun) {
        begun = true;
        shared.conductor.begin(until);
      }
      shared.conductor.advance(until);
      for (const p of performers) p.tick(until);
    },
    roomChanged(facts, when) {
      working = facts.working;
      shared.conductor.setSuspended(facts.waiting > 0, when);
      bed.setSuspended(facts.waiting > 0, when);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const p of [...performers]) p.api.dispose();
      bed.dispose();
    },
  };
}
