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
 * The Machine room's room-wide half: the air conditioning and cooling fans
 * under every desk, the mains hum of the machines, and the room every sound
 * rings in. The fans grow a little as more desks work; while anyone waits on
 * the user the hum drops out and only the fans remain. The bed starts when
 * the first desk starts work and stops a while after the last one rests (the
 * room fades the bed out first).
 * @module extensions/juggler-core/sounds/machine-room/ensemble
 */

/**
 * The hum's two notes: A2 and E3, the second and third harmonics of a 55 Hz
 * mains, so it sits in the key where 100 and 150 Hz would not.
 */
const HUM_MIDIS = Object.freeze([45, 52]);
/** The hum's share of the bed, against the fans'. */
const HUM_SHARE = 0.32;
/** The fans' lowpass with one desk working, in Hz. */
const FAN_HZ = 1100;
/** How much the fans grow with each further desk working (a gain multiple), and at most how many count. */
const FAN_GROWTH = 0.1;
const FAN_GROWTH_DESKS = 3;
/** Seconds after the last desk rests before the bed stops. */
const RUN_ON = 8;
/** The bed's gain against the kit's bed level, so its measured peak sits with Orrery's bed. */
const BED_TRIM = 2.6;

/**
 * What every desk shares, from the ensemble.
 * @typedef {object} MachineRoomShared
 * @property {BaseAudioContext} ctx - The context.
 * @property {AudioBuffer} room - The computer room's impulse response.
 * @property {(seed: string) => import('juggler/soundscape').SoundRng} rng - Seeded randomness.
 * @property {(entry: object) => void} log - Diagnostic log.
 * @property {() => number} density - Texture rate scale for the current crowd (1 alone).
 * @property {SampledSound} teleprinter - A word typed.
 * @property {SampledSound} tapeDrive - A tape drive's reel whirring up, its head chattering.
 * @property {SampledSound} diskSeek - A burst of disk seeks.
 * @property {SampledSound} terminalBell - The question's call.
 */

/** @typedef {(dest: import('juggler/soundscape-kit').Dest, options: import('juggler/soundscape-kit').PlayOptions & Record<string, unknown>) => import('juggler/soundscape-kit').Voice} SampledSound */
/** @typedef {import('juggler/soundscape').SoundRng} SoundRng */

/**
 * @typedef {object} Bed
 * @property {(growth: number, thin: boolean, at: number) => void} set - Grow the fans (0 for one
 *   desk), and thin to fans only while anyone waits.
 * @property {(at: number, time: number) => void} release - Fade out from `at` and stop.
 * @property {() => void} stop - Stop at once.
 */

/**
 * The bed: pink noise through a wandering band (fans and air conditioning)
 * with a slow breath, and the faint hum of the machines.
 * @param {BaseAudioContext} ctx - The context.
 * @param {import('juggler/soundscape-kit').Route} route - The bed's route.
 * @param {number} when - Start time.
 * @param {number} lvl - Its peak level.
 * @returns {Bed} The bed.
 */
function startBed(ctx, route, when, lvl) {
  const out = gain(ctx, 0);
  out.gain.setValueAtTime(0, when);
  out.gain.linearRampToValueAtTime(lvl, when + 3);
  out.connect(route.dry);
  const send = gain(ctx, 0.2);
  if (route.wet) out.connect(send).connect(route.wet);
  const fans = gain(ctx, 1);
  fans.connect(out);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = FAN_HZ;
  lp.Q.value = 0.5;
  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 90;
  hp.Q.value = 0.5;
  hp.connect(lp).connect(fans);
  const air = ctx.createBufferSource();
  air.buffer = noise(ctx, 'pink', { seconds: 4, seed: 'machine-room:fans' });
  air.loop = true;
  air.connect(hp);
  air.start(when);
  const hum = gain(ctx, HUM_SHARE);
  hum.connect(out);
  /** @type {AudioScheduledSourceNode[]} */
  const sources = [air];
  /** @type {AudioNode[]} */
  const nodes = [out, send, fans, lp, hp, air, hum];
  HUM_MIDIS.forEach((m, i) => {
    const osc = ctx.createOscillator();
    osc.frequency.value = mtof(m);
    const share = gain(ctx, i === 0 ? 0.6 : 0.4);
    osc.connect(share).connect(hum);
    osc.start(when);
    sources.push(osc);
    nodes.push(osc, share);
  });
  const lfos = [
    lfo(ctx, lp.frequency, { when, rate: 0.037, depth: 110 }),
    lfo(ctx, lp.frequency, { when, rate: 0.061, depth: 60 }),
    lfo(ctx, fans.gain, { when, rate: 0.13, depth: 0.06 }),
  ];
  let ended = false;
  return {
    set(growth, thin, at) {
      holdParam(fans.gain, at);
      fans.gain.setTargetAtTime(1 + growth, at, 0.8);
      holdParam(lp.frequency, at);
      lp.frequency.setTargetAtTime(FAN_HZ * (thin ? 0.85 : 1 + growth), at, 0.8);
      holdParam(hum.gain, at);
      hum.gain.setTargetAtTime(thin ? 0 : HUM_SHARE, at, 0.6);
    },
    release(at, time) {
      if (ended) return;
      ended = true;
      holdParam(out.gain, at);
      out.gain.setTargetAtTime(0, at, time / 5);
      const stop = at + time * 1.2 + 0.05;
      for (const s of sources) s.stop(stop);
      for (const l of lfos) l.stop(stop);
      air.onended = () => { for (const n of nodes) n.disconnect(); };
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
 * Create the Machine room's ensemble for one room.
 * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers.
 * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
 */
export function createMachineRoomEnsemble(host) {
  const { ctx } = host;
  let working = 0;
  let waiting = 0;
  let disposed = false;
  // A computer room: raised floor, acoustic ceiling, racks everywhere. Short
  // and damped; its length is every desk's convolution cost, twice over.
  const room = makeRoom(ctx, { size: 0.9, decay: 0.2, damping: 0.6, rng: host.rng('machine-room:room') });
  /** @type {MachineRoomShared} */
  const shared = {
    ctx,
    room,
    rng: host.rng,
    log: host.log,
    density: () => (working <= 1 ? 1 : 1 / (1 + 0.22 * (working - 1))),
    teleprinter: sampleOr(host, 'teleprinter', (dest, o) => voices.word(ctx, dest, {
      when: o.when, gain: o.gain ?? 1, chars: Number(o.chars ?? 4), rhythm: Number(o.rhythm ?? 0.1), body: Number(o.body ?? 360),
      rng: /** @type {SoundRng} */ (o.rng),
    })),
    tapeDrive: sampleOr(host, 'tape-drive', (dest, o) => {
      const rng = /** @type {SoundRng} */ (o.rng);
      const motor = Number(o.motor ?? 57);
      const g = o.gain ?? 1;
      const a = voices.whir(ctx, dest, { when: o.when, gain: g, from: motor - 7, to: motor, glide: 0.35, length: 0.85, release: 0.3 });
      voices.chatter(ctx, dest, { when: o.when + 0.4, gain: g * 0.8, n: rng.int(3, 5), rng });
      return a;
    }),
    diskSeek: sampleOr(host, 'disk-seek', (dest, o) => {
      const last = voices.seek(ctx, dest, { when: o.when, gain: o.gain ?? 1, n: Number(o.n ?? 5), rng: /** @type {SoundRng} */ (o.rng) });
      return last + 0.1;
    }),
    terminalBell: sampleOr(host, 'terminal-bell', (dest, o) => voices.terminalBell(ctx, dest, { when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 86) })),
  };
  const bedRoute = routeInto(host.bed, room);
  /** @type {Bed|null} */
  let bed = null;
  /** @type {Set<import('./performer.js').MachineRoomPerformer>} */
  const performers = new Set();

  /** @param {number} when */
  function steer(when) {
    const growth = FAN_GROWTH * Math.min(FAN_GROWTH_DESKS, Math.max(0, working - 1));
    const thin = waiting > 0;
    if (working > 0 && !bed) {
      bed = startBed(ctx, bedRoute, when, level('bed') * BED_TRIM);
      bed.set(thin ? 0 : growth, thin, when + 0.01);
    } else if (working === 0 && bed) {
      bed.release(when + RUN_ON, 3);
      bed = null;
    } else if (bed) {
      bed.set(thin ? 0 : growth, thin, when);
    }
  }

  return {
    createPerformer(seed, options) {
      /** @type {import('./performer.js').MachineRoomPerformer} */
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
      bed?.stop();
      bed = null;
      bedRoute.dispose();
    },
  };
}
