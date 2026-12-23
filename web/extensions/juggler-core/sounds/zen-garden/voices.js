//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { burst, ping, strike, thump, mtof, MAX_HZ } from 'juggler/soundscape-kit';

/**
 * The Zen garden's sounds: water drops, a skipped stone, rake strokes in
 * gravel, water pouring into bamboo, wind chimes and the breeze that moves
 * them, the shishi-odoshi's knock, a temple bowl (rin) and a singing bowl.
 * Every one takes the gain it should peak at (measured at 48 kHz, so `gain`
 * is the voice's peak, not its filter's input) and returns when it has rung
 * out. The performer (`performer.js`) decides which plays when.
 *
 * Water is pitched sine, never hiss: a drop is a bubble's bloop (a sine whose
 * pitch rises as it rings) under the faintest tick of its impact. Gravel is
 * grains of noise with a dull body under them, every band below 2.6 kHz and
 * the breeze below the chimes. Every pitched voice is in the shared key.
 * @module extensions/juggler-core/sounds/zen-garden/voices
 */

/** @typedef {import('juggler/soundscape-kit').Dest} Dest */
/** @typedef {import('juggler/soundscape-kit').Timbre} Timbre */
/** @typedef {import('juggler/soundscape').SoundRng} SoundRng */
/** @typedef {'bamboo'|'brass'|'glass'|'clay'} Material */

/**
 * A wind chime's timbre by what it is made of, and the gain that makes `gain`
 * its peak. Every partial is a whole multiple of the note, so a chime is in
 * the key all the way up; brass has a twin a few cents off its fundamental,
 * so it shimmers as it rings.
 * @type {Readonly<Record<Material, { timbre: Timbre, norm: number }>>}
 */
const MATERIALS = Object.freeze({
  bamboo: { timbre: { attack: 0.006, decay: 0.9, partials: [[1, 1, 1], [2, 0.16, 0.4], [3, 0.24, 0.25], [4, 0.04, 0.15]] }, norm: 0.97 },
  brass: { timbre: { attack: 0.006, decay: 3.4, partials: [[1, 1, 1], [1.0025, 0.55, 1], [2, 0.1, 0.6], [3, 0.16, 0.45], [4, 0.05, 0.3]] }, norm: 0.71 },
  glass: { timbre: { attack: 0.006, decay: 2.2, partials: [[1, 1, 1], [2, 0.1, 0.5], [3, 0.06, 0.35]], fm: { ratio: 2, index: 0.7, fall: 0.15 } }, norm: 0.98 },
  clay: { timbre: { attack: 0.008, decay: 0.75, partials: [[1, 1, 1], [2, 0.25, 0.3], [3, 0.08, 0.2]] }, norm: 0.93 },
});

/** The chime that calls: brass, ringing on. */
const CALL_CHIME = MATERIALS.brass;

/**
 * A rin: a small temple bowl struck once, its fundamental beating gently
 * against a twin, its octave and twelfth ringing long.
 * @type {Timbre}
 */
const RIN = { attack: 0.006, decay: 6, partials: [[1, 1, 1], [1.004, 0.5, 1], [2, 0.22, 0.7], [3, 0.14, 0.5], [4, 0.04, 0.3]] };

/**
 * A singing bowl: two close partials beating about twice a second, soft
 * overtones, a slow fade.
 * @type {Timbre}
 */
const BOWL = { attack: 0.03, decay: 6, partials: [[1, 1, 1], [1.0085, 0.85, 1], [2, 0.08, 0.5], [3, 0.1, 0.35]] };

/**
 * One wind chime.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number, material: Material, cents?: number, decayScale?: number, wet?: number }} o -
 *   `cents` puts it out of tune.
 * @returns {number} When it has rung out.
 */
export function chime(ctx, dest, o) {
  const m = MATERIALS[o.material];
  return strike(ctx, dest, {
    when: o.when, hz: mtof(o.midi + (o.cents ?? 0) / 100), vel: o.gain * m.norm, timbre: m.timbre,
    decayScale: o.decayScale, wet: o.wet ?? 0.3,
  });
}

/**
 * A water drop: the faint tick of its impact, then the bubble it traps,
 * ringing as a sine whose pitch rises (`rise`: 0.5 rises to 150%).
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number, rise?: number, decay?: number, tick?: number, tickHz?: number, wet?: number }} o -
 *   `tick`: the impact's share (default 0.25); `tickHz`: its band (lower is farther off).
 * @returns {number} When it has rung out.
 */
export function drop(ctx, dest, o) {
  const rise = o.rise ?? 0.45;
  const decay = o.decay ?? 0.11;
  const wet = o.wet ?? 0.25;
  const tick = o.tick ?? 0.25;
  if (tick > 0) {
    burst(ctx, dest, {
      when: o.when, gain: o.gain * tick * 3, duration: 0.012, colour: 'white', hz: o.tickHz ?? 2400, q: 1.2,
      lowpass: Math.min(4000, (o.tickHz ?? 2400) * 1.6), wet,
    });
  }
  const hz = Math.min(mtof(o.midi), MAX_HZ / (1 + rise));
  return ping(ctx, dest, { when: o.when + 0.004, gain: o.gain * 0.97, hz, drop: -rise, dropTime: decay * 0.7, decay, wet });
}

/**
 * A stone skipped across the pond: plinks falling in pitch, each hop shorter
 * than the last as the stone slows, then it sinks. Under a second.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midis: number[], rng: SoundRng, distant?: boolean }} o -
 *   `midis`, falling, one per hop; `distant`, far across the water: softer
 *   edges and more of the garden's reverb.
 * @returns {number} When it has rung out.
 */
export function skip(ctx, dest, o) {
  const { rng } = o;
  const wet = o.distant ? 0.9 : 0.25;
  const tickHz = o.distant ? 1100 : 2200;
  let t = o.when;
  let gap = rng.range(0.2, 0.25);
  let end = t;
  o.midis.forEach((midi, k) => {
    end = Math.max(end, drop(ctx, dest, {
      when: t, gain: o.gain * 1.16 * (1 - 0.13 * k) * rng.range(0.85, 1), midi, rise: -0.2, decay: 0.09, tick: o.distant ? 0.15 : 0.4, tickHz, wet,
    }));
    t += gap;
    gap *= 0.72;
  });
  const last = o.midis[o.midis.length - 1] ?? 69;
  return Math.max(end, drop(ctx, dest, { when: t, gain: o.gain * 0.52, midi: last - 12, rise: 0.6, decay: 0.12, tick: 0, wet }));
}

/**
 * A rake drawn through gravel: grains of noise whose band climbs from `from`
 * to `to`, over a dull band of the stones shifting. `dests`, when given, pans
 * the stroke: each part of it goes to the next.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, rng: SoundRng, length?: number, from?: number, to?: number, dests?: Dest[], wet?: number }} o -
 *   `length` in seconds (default 0.4; at most a second).
 * @returns {number} When it has rung out.
 */
export function rake(ctx, dest, o) {
  const { rng } = o;
  const length = Math.min(1, o.length ?? 0.4);
  const from = o.from ?? 1500;
  const to = o.to ?? 3000;
  const wet = o.wet ?? 0.2;
  const g = o.gain * 0.93;
  const dests = o.dests?.length ? o.dests : [dest];
  let end = burst(ctx, dests[0] ?? dest, {
    when: o.when, gain: g * 2.6, duration: length + 0.05, attack: length * 0.35, release: length * 0.5,
    colour: 'brown', hz: 420, toHz: 560, q: 1.2, lowpass: 1200, wet,
  });
  let t = o.when;
  while (t < o.when + length - 0.02) {
    const pos = (t - o.when) / length;
    const env = Math.sin(Math.PI * Math.min(1, pos + 0.08));
    const into = dests[Math.min(dests.length - 1, Math.floor(pos * dests.length))] ?? dest;
    end = Math.max(end, burst(ctx, into, {
      when: t, gain: g * 4.2 * env * rng.range(0.5, 1), duration: rng.range(0.02, 0.032), colour: 'pink',
      hz: from * (to / from) ** pos, q: 1.4, lowpass: 2600, offset: rng.range(0, 1.9), wet,
    }));
    t += rng.range(0.018, 0.032);
  }
  return end;
}

/**
 * Water pouring into a bamboo pipe: the stream's rush, and bubbles gurgling
 * up through `notes` (ascending) as the pipe fills. `length` seconds, at
 * most a second.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, notes: number[], rng: SoundRng, length?: number }} o
 * @returns {number} When it has rung out.
 */
export function pour(ctx, dest, o) {
  const { rng } = o;
  const length = Math.min(0.95, o.length ?? 0.8);
  const g = o.gain * 0.9;
  let end = burst(ctx, dest, {
    when: o.when, gain: g * 2.2, duration: length, attack: 0.08, release: length * 0.4,
    colour: 'pink', hz: 650, toHz: 1000, q: 2, lowpass: 1800, offset: rng.range(0, 1.9), wet: 0.2,
  });
  const n = rng.int(6, 9);
  for (let k = 0; k < n; k++) {
    const pos = k / n;
    const midi = o.notes[Math.min(o.notes.length - 1, Math.floor(pos * o.notes.length))] ?? 69;
    end = Math.max(end, drop(ctx, dest, {
      when: o.when + 0.04 + pos * length * 0.9 + rng.range(0, 0.04), gain: g * rng.range(0.55, 0.9), midi,
      rise: rng.range(0.25, 0.4), decay: rng.range(0.05, 0.08), tick: 0, wet: 0.2,
    }));
  }
  return end;
}

/**
 * A slow gurgle: a few low, round bubbles.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, notes: number[], rng: SoundRng }} o - `notes` to pick them from.
 * @returns {number} When it has rung out.
 */
export function gurgle(ctx, dest, o) {
  const { rng } = o;
  const n = rng.int(2, 4);
  let t = o.when;
  let end = t;
  for (let k = 0; k < n; k++) {
    end = Math.max(end, drop(ctx, dest, { when: t, gain: o.gain * 1.1 * rng.range(0.7, 1), midi: rng.pick(o.notes), rise: 0.6, decay: 0.15, tick: 0, wet: 0.3 }));
    t += rng.range(0.14, 0.28);
  }
  return end;
}

/**
 * A breath of breeze: pink noise in a band under the chimes, swelling and
 * falling away. `length` seconds.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, length: number, hz: number, rng: SoundRng }} o - `hz`: the band it starts in.
 * @returns {number} When it has rung out.
 */
export function breeze(ctx, dest, o) {
  return burst(ctx, dest, {
    when: o.when, gain: o.gain * 2.6, duration: o.length, attack: o.length * 0.4, release: o.length * 0.55,
    colour: 'pink', hz: o.hz, toHz: o.hz * 1.35, q: 0.7, lowpass: 1400, offset: o.rng.range(0, 1.9), wet: 0.3,
  });
}

/**
 * The shishi-odoshi's knock: the bamboo arm's hollow tock on its stone.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number, wet?: number }} o
 * @returns {number} When it has rung out.
 */
export function knock(ctx, dest, o) {
  const g = o.gain * 0.9;
  const wet = o.wet ?? 0.3;
  const a = strike(ctx, dest, { when: o.when, midi: o.midi, vel: g * 0.7, timbre: 'wood', decayScale: 0.7, wet });
  const b = ping(ctx, dest, { when: o.when, gain: g * 0.6, midi: o.midi, resonant: true, q: 18, decay: 0.2, wet });
  const c = thump(ctx, dest, { when: o.when, gain: g * 0.45, hz: 110, decay: 0.12, body: 0.7, bodyHz: 380, wet });
  return Math.max(a, b, c);
}

/**
 * Water spilling from the tipped bamboo into the basin: a short rush and a
 * few bubbles.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, notes: number[], rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function spill(ctx, dest, o) {
  const { rng } = o;
  let end = burst(ctx, dest, {
    when: o.when, gain: o.gain * 2.6, duration: 0.8, attack: 0.03, release: 0.5,
    colour: 'pink', hz: 950, toHz: 500, q: 1.2, lowpass: 2000, offset: rng.range(0, 1.9), wet: 0.3,
  });
  for (let k = 0; k < 4; k++) {
    end = Math.max(end, drop(ctx, dest, { when: o.when + 0.1 + k * rng.range(0.09, 0.16), gain: o.gain * rng.range(0.4, 0.7), midi: rng.pick(o.notes), rise: 0.4, decay: 0.08, tick: 0 }));
  }
  return end;
}

/**
 * A splash with nothing after it.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function splash(ctx, dest, o) {
  return burst(ctx, dest, {
    when: o.when, gain: o.gain * 3.3, duration: 0.45, attack: 0.008, release: 0.35,
    colour: 'pink', hz: 1300, toHz: 600, q: 0.9, lowpass: 2400, offset: o.rng.range(0, 1.9), wet: 0.3,
  });
}

/**
 * A heavy stone dropped into the pond: the thump of it going in, the splash,
 * and the big low bubble it takes down.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function stone(ctx, dest, o) {
  const g = o.gain * 0.7;
  const a = thump(ctx, dest, { when: o.when, gain: g * 0.6, hz: 85, decay: 0.25, body: 0.8, bodyHz: 260, wet: 0.3 });
  const b = splash(ctx, dest, { when: o.when + 0.01, gain: g * 0.55, rng: o.rng });
  const c = drop(ctx, dest, { when: o.when + 0.05, gain: g, midi: 54, rise: 0.7, decay: 0.32, tick: 0, wet: 0.35 });
  return Math.max(a, b, c);
}

/**
 * The rin, struck once with a soft mallet and left to ring.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function rin(ctx, dest, o) {
  const g = o.gain * 0.67;
  burst(ctx, dest, { when: o.when, gain: g * 0.4, duration: 0.012, hz: 1800, q: 1.5, lowpass: 3500, wet: 0.35 });
  return strike(ctx, dest, { when: o.when + 0.003, midi: o.midi, vel: g, timbre: RIN, wet: 0.35 });
}

/**
 * A singing bowl's hum, beating slowly and fading over six seconds.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function bowl(ctx, dest, o) {
  return strike(ctx, dest, { when: o.when, midi: o.midi, vel: o.gain * 0.54, timbre: BOWL, wet: 0.35 });
}

/**
 * The call's chime: notes rung in turn on the calling chime, the last left
 * to ring.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midis: number[], gap?: number }} o
 * @returns {number} When it has rung out.
 */
export function phrase(ctx, dest, o) {
  const gap = o.gap ?? 0.28;
  const g = o.gain * 0.81;
  let end = o.when;
  o.midis.forEach((midi, k) => {
    const last = k === o.midis.length - 1;
    end = Math.max(end, strike(ctx, dest, {
      when: o.when + k * gap, midi, vel: g * CALL_CHIME.norm * (last ? 1 : 0.8), timbre: CALL_CHIME.timbre,
      decayScale: last ? 0.9 : 0.5, wet: 0.35,
    }));
  });
  return end;
}

/**
 * A gust: the breeze rising hard, and the chimes knocking together, each
 * struck a little out of tune. Both grow with `strain`. Under two seconds.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, strain: number, midis: number[], material: Material, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function gust(ctx, dest, o) {
  const { rng } = o;
  const s = Math.max(0, Math.min(1, o.strain / 5));
  const g = o.gain * 0.45;
  let end = burst(ctx, dest, {
    when: o.when, gain: g * 4.6 * (0.6 + 0.4 * s), duration: 1.6, attack: 0.45, release: 0.9,
    colour: 'pink', hz: 450, toHz: 1100, q: 0.8, lowpass: 1600, offset: rng.range(0, 1.9), wet: 0.3,
  });
  const n = 3 + Math.round(4 * s);
  const cents = 8 + 30 * s;
  let t = o.when + 0.3;
  for (let k = 0; k < n; k++) {
    end = Math.max(end, chime(ctx, dest, {
      when: t, gain: g * rng.range(0.6, 1), midi: rng.pick(o.midis), material: o.material,
      cents: rng.range(-cents, cents), decayScale: 0.7,
    }));
    t += rng.range(0.06, 0.16);
  }
  return end;
}
