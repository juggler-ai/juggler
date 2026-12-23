//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import {
  makeRoom, routeInto, sampleOr, gain, lfo, noise, mtof, level, holdParam,
} from 'juggler/soundscape-kit';
import { createPerformer } from './performer.js';
import * as voices from './voices.js';

/**
 * The Engine room's room-wide half: the main engine under every desk, and the
 * hull every sound rings in. The engine runs as hard as the room works: its
 * revs (pitch, and the rate of its chug) climb with the number of desks
 * working, and fall back to idle while anyone waits on the user. It starts when
 * the first desk starts work and stops a while after the last one rests (the
 * room fades the bed out first).
 * @module extensions/juggler-core/sounds/engine-room/ensemble
 */

/** The engine at idle: D1, so its harmonics sit in the shared key. */
const IDLE_MIDI = 26;
/**
 * Revs, in semitones above idle, by how many desks work: idle, then the
 * fourth (G1) and the fifth (A1). Each rests on a note whose low harmonics
 * are in the key, as the engine is heard mostly through them.
 */
const REVS = Object.freeze([0, 5, 7]);
/** Seconds the engine takes to change revs. */
const SPOOL = 5;
/** Seconds after the last desk rests before the engine stops. */
const RUN_ON = 8;
/** The engine's gain against the kit's bed level, so its measured peak sits with Orrery's bed. */
const ENGINE_TRIM = 1;
/** The engine's gain while it idles for someone waiting. */
const IDLE_SHARE = 0.7;

/**
 * What every desk shares, from the ensemble.
 * @typedef {object} EngineRoomShared
 * @property {BaseAudioContext} ctx - The context.
 * @property {AudioBuffer} hull - The hull's impulse response.
 * @property {(seed: string) => import('juggler/soundscape').SoundRng} rng - Seeded randomness.
 * @property {(entry: object) => void} log - Diagnostic log.
 * @property {() => number} density - Texture rate scale for the current crowd (1 alone).
 * @property {SampledSound} sonar - The question's call.
 * @property {SampledSound} telegraph - The approval's call.
 * @property {SampledSound} shipsBell - A finished turn.
 */

/** @typedef {(dest: import('juggler/soundscape-kit').Dest, options: import('juggler/soundscape-kit').PlayOptions & Record<string, unknown>) => import('juggler/soundscape-kit').Voice} SampledSound */

/**
 * The main engine, synthesised: a sawtooth with a sub-octave and brown noise
 * through a low-pass that wanders, a triangle on the third harmonic (the
 * part small speakers play), and a chug at a rate that follows the revs.
 * `rate` moves the revs; the low-pass opens as they climb.
 * @param {BaseAudioContext} ctx - The context.
 * @param {import('juggler/soundscape-kit').Dest} dest - The bed's route.
 * @param {import('juggler/soundscape-kit').PlayOptions} o - Start time and gain.
 * @returns {import('juggler/soundscape-kit').Voice} The engine.
 */
function synthEngine(ctx, dest, o) {
  const { when } = o;
  const route = 'dry' in dest ? dest : { dry: dest, wet: null };
  const f = mtof(IDLE_MIDI);
  const out = ctx.createGain();
  out.gain.setValueAtTime(0, when);
  out.gain.linearRampToValueAtTime(o.gain ?? 1, when + 3);
  out.connect(route.dry);
  const send = gain(ctx, 0.25);
  if (route.wet) out.connect(send).connect(route.wet);
  const chug = gain(ctx, 1);
  chug.connect(out);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 240;
  lp.Q.value = 0.7;
  lp.connect(chug);
  const hp3 = ctx.createBiquadFilter();
  hp3.type = 'lowpass';
  hp3.frequency.value = 500;
  hp3.connect(chug);
  /** @type {{ osc: OscillatorNode, mult: number }[]} */
  const oscs = [];
  /** @type {AudioNode[]} */
  const nodes = [out, send, chug, lp, hp3];
  /**
   * @param {OscillatorType} wave
   * @param {number} mult
   * @param {number} g
   * @param {AudioNode} into
   */
  const osc = (wave, mult, g, into) => {
    const node = ctx.createOscillator();
    node.type = wave;
    node.frequency.value = f * mult;
    const share = gain(ctx, g);
    node.connect(share).connect(into);
    node.start(when);
    oscs.push({ osc: node, mult });
    nodes.push(node, share);
  };
  osc('sawtooth', 1, 1, lp);
  osc('sine', 0.5, 0.4, lp);
  osc('triangle', 3, 0.3, hp3);
  const rumble = ctx.createBufferSource();
  rumble.buffer = noise(ctx, 'brown', { seed: 'engine-room' });
  rumble.loop = true;
  const rumbleShare = gain(ctx, 0.7);
  rumble.connect(rumbleShare).connect(lp);
  rumble.start(when);
  nodes.push(rumble, rumbleShare);
  const chugLfo = lfo(ctx, chug.gain, { when, rate: f / 30, depth: 0.22 });
  const wander = [lfo(ctx, lp.frequency, { when, rate: 0.043, depth: 40 }), lfo(ctx, lp.frequency, { when, rate: 0.071, depth: 22 })];
  /** @type {AudioScheduledSourceNode[]} */
  const sources = [...oscs.map((v) => v.osc), rumble];
  let ended = false;
  const lfos = [chugLfo, ...wander];
  return {
    end: Infinity,
    rate(r, at, time = SPOOL) {
      for (const v of oscs) {
        holdParam(v.osc.frequency, at);
        v.osc.frequency.setTargetAtTime(f * v.mult * r, at, time / 3);
      }
      chugLfo.rate((f * r) / 30, at, time);
      holdParam(lp.frequency, at);
      lp.frequency.setTargetAtTime(240 + 220 * (r - 1), at, time / 3);
    },
    level(v, at, time = 2) {
      holdParam(out.gain, at);
      out.gain.setTargetAtTime(v, at, time / 3);
    },
    release(at, time = 3) {
      if (ended) return;
      ended = true;
      holdParam(out.gain, at);
      out.gain.setTargetAtTime(0, at, time / 5);
      const stop = at + time * 1.2 + 0.05;
      for (const s of sources) s.stop(stop);
      for (const l of lfos) l.stop(stop);
      const first = sources[0];
      if (first) first.onended = () => { for (const n of nodes) n.disconnect(); };
    },
    stop() {
      if (ended) return;
      ended = true;
      for (const s of sources) s.stop();
      for (const l of lfos) l.stop();
      for (const n of nodes) n.disconnect();
    },
  };
}

/**
 * Create the Engine room's ensemble for one room.
 * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers.
 * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
 */
export function createEngineRoomEnsemble(host) {
  const { ctx } = host;
  let working = 0;
  let waiting = 0;
  let disposed = false;
  // A steel hull: short and fairly bright. Its length is every desk's
  // convolution cost, twice over (texture and cues), so it ends where its
  // tail has fallen about 30 dB.
  const hull = makeRoom(ctx, { size: 1.5, decay: 0.42, damping: 0.5, rng: host.rng('engine-room:hull') });
  /** @type {EngineRoomShared} */
  const shared = {
    ctx,
    hull,
    rng: host.rng,
    log: host.log,
    density: () => (working <= 1 ? 1 : 1 / (1 + 0.22 * (working - 1))),
    sonar: sampleOr(host, 'sonar', (dest, o) => voices.sonar(ctx, dest, { when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 81) })),
    telegraph: sampleOr(host, 'telegraph', (dest, o) => voices.telegraph(ctx, dest, { when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 83) })),
    shipsBell: sampleOr(host, 'ships-bell', (dest, o) => voices.shipsBell(ctx, dest, { when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 74) })),
  };
  const bedRoute = routeInto(host.bed, hull);
  const engineSound = sampleOr(host, 'engine', (dest, o) => synthEngine(ctx, dest, o));
  /** @type {import('juggler/soundscape-kit').Voice|null} */
  let engine = null;
  /** @type {Set<import('./performer.js').EngineRoomPerformer>} */
  const performers = new Set();

  /** @returns {number} The engine's revs for the room as it stands, as a rate. */
  const revs = () => 2 ** ((waiting > 0 ? 0 : REVS[Math.min(working, REVS.length - 1)] ?? 0) / 12);
  /** @returns {number} The engine's gain for the room as it stands. */
  const engineGain = () => level('bed') * ENGINE_TRIM * (waiting > 0 ? IDLE_SHARE : 1);

  /** @param {number} when */
  function steer(when) {
    if (working > 0 && !engine) {
      engine = engineSound(bedRoute, { when, gain: engineGain(), loop: true, attack: 3 });
      engine.rate(revs(), when + 0.5);
    } else if (working === 0 && engine) {
      engine.release(when + RUN_ON, 3);
      engine = null;
    } else if (engine) {
      engine.rate(revs(), when);
      engine.level(engineGain(), when);
    }
  }

  return {
    createPerformer(seed, options) {
      /** @type {import('./performer.js').EngineRoomPerformer} */
      const perf = createPerformer(shared, seed, options, () => { performers.delete(perf); });
      performers.add(perf);
      return perf.api;
    },
    advance(until) {
      if (disposed) return;
      for (const p of performers) p.tick(until);
    },
    roomChanged(facts, when) {
      if (disposed) return;
      working = facts.working;
      waiting = facts.waiting;
      steer(when);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const p of [...performers]) p.api.dispose();
      engine?.stop();
      engine = null;
      bedRoute.dispose();
    },
  };
}
