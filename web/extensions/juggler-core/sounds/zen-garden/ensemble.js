//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import {
  makeRoom, routeInto, sampleOr, gain, noise, wander, level, holdParam, scaleNotes, SCALES,
} from 'juggler/soundscape-kit';
import { createPerformer } from './performer.js';
import * as voices from './voices.js';

/**
 * The Zen garden's room-wide half: the stream that runs under every desk, and
 * the garden every sound rings in. The stream runs a little fuller as more
 * desks work; while anyone waits on the user it drops back to a thin trickle.
 * It starts when the first desk starts work and stops a while after the last
 * one rests (the room fades the bed out first).
 *
 * Cheap water sounds like static, so the stream is never steady noise: a
 * body of dark noise round 300–900 Hz whose strength and band surge at
 * random, a narrower burble over it that wanders several times a second, and
 * small bubbles rising through it now and then.
 * @module extensions/juggler-core/sounds/zen-garden/ensemble
 */

/** How much fuller the stream runs with each further desk working, and at most how many count. */
const FLOW_GROWTH = 0.1;
const FLOW_GROWTH_DESKS = 3;
/** The stream's flow while anyone waits: a thin trickle. */
const TRICKLE = 0.4;
/** Seconds after the last desk rests before the stream stops. */
const RUN_ON = 8;
/** The stream's gain against the kit's bed level, so its measured peak sits with Orrery's bed. */
const BED_TRIM = 1.7;
/** A bubble in the stream, against the stream's own level. */
const BUBBLE_SHARE = 0.45;
/** The notes the stream's bubbles rise from: F♯4 to F♯5. */
const BUBBLE_NOTES = Object.freeze(scaleNotes(SCALES.pentatonic, 66, 78));

/**
 * What every desk shares, from the ensemble.
 * @typedef {object} ZenGardenShared
 * @property {BaseAudioContext} ctx - The context.
 * @property {AudioBuffer} garden - The garden's impulse response.
 * @property {(seed: string) => import('juggler/soundscape').SoundRng} rng - Seeded randomness.
 * @property {(entry: object) => void} log - Diagnostic log.
 * @property {() => number} density - Texture rate scale for the current crowd (1 alone).
 * @property {SampledSound} drop - One water drop.
 * @property {SampledSound} bambooKnock - The shishi-odoshi's knock.
 * @property {SampledSound} rin - The approval's call.
 */

/** @typedef {(dest: import('juggler/soundscape-kit').Dest, options: import('juggler/soundscape-kit').PlayOptions & Record<string, unknown>) => import('juggler/soundscape-kit').Voice} SampledSound */

/**
 * The stream, synthesised. `level` moves its flow as well as its gain: the
 * body follows the flow more steeply than the burble over it, so a stream
 * turned down thins to a trickle rather than only growing quieter.
 * @param {BaseAudioContext} ctx - The context.
 * @param {import('juggler/soundscape-kit').Dest} dest - The bed's route.
 * @param {import('juggler/soundscape-kit').PlayOptions} o - Start time and gain.
 * @returns {import('juggler/soundscape-kit').Voice} The stream.
 */
function synthStream(ctx, dest, o) {
  const { when } = o;
  const base = o.gain ?? 1;
  const route = 'dry' in dest ? dest : { dry: dest, wet: null };
  const out = gain(ctx, 0);
  out.gain.setValueAtTime(0, when);
  out.gain.linearRampToValueAtTime(base, when + 3);
  out.connect(route.dry);
  const send = gain(ctx, 0.15);
  if (route.wet) out.connect(send).connect(route.wet);
  /** @type {AudioScheduledSourceNode[]} */
  const sources = [];
  /** @type {AudioNode[]} */
  const nodes = [out, send];
  /**
   * One layer: looping noise through a band and a lowpass, an amplitude the
   * wanders move, and a share the flow sets.
   * @param {import('juggler/soundscape-kit').NoiseColour} colour
   * @param {string} seed
   * @param {{ hz: number, q: number, lowpass: number, amp: number }} shape
   * @returns {{ band: BiquadFilterNode, amp: GainNode, share: GainNode }} What moves it.
   */
  const layer = (colour, seed, shape) => {
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx, colour, { seconds: 4, seed });
    src.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = shape.hz;
    band.Q.value = shape.q;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = shape.lowpass;
    lp.Q.value = 0.5;
    const amp = gain(ctx, shape.amp);
    const share = gain(ctx, 1);
    src.connect(band).connect(lp).connect(amp).connect(share).connect(out);
    src.start(when);
    sources.push(src);
    nodes.push(src, band, lp, amp, share);
    return { band, amp, share };
  };
  // The body: dark water, surging every few seconds.
  const body = layer('brown', 'zen-garden:stream', { hz: 480, q: 0.7, lowpass: 950, amp: 1 });
  // The burble: a narrower band over it, its pitch and strength flickering.
  const burble = layer('pink', 'zen-garden:burble', { hz: 1000, q: 3, lowpass: 1600, amp: 0.55 });
  const wanders = [
    wander(ctx, body.amp.gain, { when, rate: 0.4, depth: 0.35, seed: 'zen-garden:surge' }),
    wander(ctx, body.band.frequency, { when, rate: 0.25, depth: 170, seed: 'zen-garden:surge-hz' }),
    wander(ctx, burble.amp.gain, { when, rate: 9, depth: 0.45, seed: 'zen-garden:burble' }),
    wander(ctx, burble.band.frequency, { when, rate: 5, depth: 300, seed: 'zen-garden:burble-hz' }),
  ];
  let ended = false;
  return {
    end: Infinity,
    rate() {},
    level(v, at, time = 2) {
      const flow = v / base;
      holdParam(body.share.gain, at);
      body.share.gain.setTargetAtTime(flow ** 1.5, at, time / 3);
      holdParam(burble.share.gain, at);
      burble.share.gain.setTargetAtTime(flow, at, time / 3);
    },
    release(at, time = 3) {
      if (ended) return;
      ended = true;
      holdParam(out.gain, at);
      out.gain.setTargetAtTime(0, at, time / 5);
      const stop = at + time * 1.2 + 0.05;
      for (const s of sources) s.stop(stop);
      for (const w of wanders) w.stop(stop);
      const first = sources[0];
      if (first) first.onended = () => { for (const n of nodes) n.disconnect(); };
    },
    stop() {
      if (ended) return;
      ended = true;
      for (const s of sources) s.stop();
      for (const w of wanders) w.stop();
      for (const n of nodes) n.disconnect();
    },
  };
}

/**
 * Create the Zen garden's ensemble for one room.
 * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers.
 * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
 */
export function createZenGardenEnsemble(host) {
  const { ctx } = host;
  let working = 0;
  let waiting = 0;
  let disposed = false;
  // Open air between a wall and the trees: a short, soft reflection. Its
  // length is every desk's convolution cost, twice over.
  const garden = makeRoom(ctx, { size: 0.9, decay: 0.22, damping: 0.65, rng: host.rng('zen-garden:garden') });
  /** @type {ZenGardenShared} */
  const shared = {
    ctx,
    garden,
    rng: host.rng,
    log: host.log,
    density: () => (working <= 1 ? 1 : 1 / (1 + 0.22 * (working - 1))),
    drop: sampleOr(host, 'drop', (dest, o) => voices.drop(ctx, dest, {
      when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 76), rise: Number(o.rise ?? 0.45),
    })),
    bambooKnock: sampleOr(host, 'bamboo-knock', (dest, o) => voices.knock(ctx, dest, { when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 69) })),
    rin: sampleOr(host, 'rin', (dest, o) => voices.rin(ctx, dest, { when: o.when, gain: o.gain ?? 1, midi: Number(o.midi ?? 74) })),
  };
  const bedRoute = routeInto(host.bed, garden);
  const streamSound = sampleOr(host, 'stream', (dest, o) => synthStream(ctx, dest, o));
  // A recorded stream has its own bubbles.
  const bubbling = !host.samples.get('stream');
  const bubbleRng = host.rng('zen-garden:bubbles');
  /** @type {import('juggler/soundscape-kit').Voice|null} */
  let stream = null;
  let nextBubble = Infinity;
  /** @type {Set<import('./performer.js').ZenGardenPerformer>} */
  const performers = new Set();

  /** @returns {number} The stream's flow for the room as it stands (1 for one desk). */
  const flow = () => (waiting > 0 ? TRICKLE : 1 + FLOW_GROWTH * Math.min(FLOW_GROWTH_DESKS, Math.max(0, working - 1)));
  const streamGain = () => level('bed') * BED_TRIM;

  /** @param {number} when */
  function steer(when) {
    if (working > 0 && !stream) {
      stream = streamSound(bedRoute, { when, gain: streamGain(), loop: true, attack: 3 });
      stream.level(streamGain() * flow(), when + 0.01);
      if (bubbling) nextBubble = when + 3;
    } else if (working === 0 && stream) {
      stream.release(when + RUN_ON, 3);
      stream = null;
      nextBubble = Infinity;
    } else if (stream) {
      stream.level(streamGain() * flow(), when);
    }
  }

  /**
   * The stream's bubbles due before `until`: one to three at a time, rarer
   * as the stream thins.
   * @param {number} until
   */
  function bubble(until) {
    while (nextBubble < until) {
      const f = flow();
      const n = bubbleRng.int(1, 3);
      for (let k = 0; k < n; k++) {
        voices.drop(ctx, bedRoute, {
          when: nextBubble + k * bubbleRng.range(0.06, 0.14), gain: streamGain() * BUBBLE_SHARE * Math.min(1, f) * bubbleRng.range(0.5, 1),
          midi: bubbleRng.pick(BUBBLE_NOTES), rise: bubbleRng.range(0.3, 0.5), decay: bubbleRng.range(0.04, 0.07), tick: 0, wet: 0.3,
        });
      }
      nextBubble += bubbleRng.range(0.4, 2.4) / f;
    }
  }

  return {
    createPerformer(seed, options) {
      /** @type {import('./performer.js').ZenGardenPerformer} */
      const perf = createPerformer(shared, seed, options, () => { performers.delete(perf); });
      performers.add(perf);
      return perf.api;
    },
    advance(until) {
      if (disposed) return;
      bubble(until);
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
      stream?.stop();
      stream = null;
      nextBubble = Infinity;
      bedRoute.dispose();
    },
  };
}
