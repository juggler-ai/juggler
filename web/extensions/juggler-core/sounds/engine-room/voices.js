//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { burst, ping, strike, hold, thump, mtof } from 'juggler/soundscape-kit';

/**
 * The Engine room's sounds, each one machine part: valve ticks, piston
 * chuffs, ratchet and chain clicks, a radio behind a bulkhead, a wrench on a
 * pipe, a turbine, a press, a starter motor, and the bridge's sonar,
 * telegraph, bell and horn. Every one takes the gain it should peak at
 * (measured, so `gain` is the voice's peak, not its filter's input) and
 * returns when it has rung out. The performer (`performer.js`) decides which
 * plays when.
 *
 * Everything metal rings at the desk's pipe pitch (in the kit's key);
 * everything that hisses is band-passed below 4 kHz and is quieter than the
 * bells.
 * @module extensions/juggler-core/sounds/engine-room/voices
 */

/** @typedef {import('juggler/soundscape-kit').Dest} Dest */
/** @typedef {import('juggler/soundscape').SoundRng} SoundRng */

/**
 * A struck pipe: the modes of a free bar (1, 2.76, 5.40, 8.93), uppers dying
 * fast, so a clank is metal without a ring that lingers.
 * @type {import('juggler/soundscape-kit').Timbre}
 */
const PIPE = { attack: 0.005, decay: 0.8, partials: [[1, 1, 1], [2.76, 0.32, 0.45], [5.4, 0.1, 0.25], [8.93, 0.035, 0.15]] };

/**
 * A ship's bell: a hum an octave down, a strong prime, and bronze's inharmonic
 * uppers, ringing long.
 * @type {import('juggler/soundscape-kit').Timbre}
 */
const SHIP_BELL = {
  attack: 0.006, decay: 3.6,
  partials: [[0.5, 0.22, 1.1], [1, 1, 1], [2, 0.38, 0.75], [2.66, 0.14, 0.5], [3.01, 0.12, 0.45], [4.1, 0.05, 0.3]],
};

/**
 * The engine-order telegraph's small bell: bright and short.
 * @type {import('juggler/soundscape-kit').Timbre}
 */
const GONG = { attack: 0.006, decay: 1.5, partials: [[1, 1, 1], [2.32, 0.3, 0.5], [4.25, 0.08, 0.3]] };

/**
 * A short click: a band of noise, and a faint metal ring under it.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, hz: number, q?: number, ring?: number, ringGain?: number, ringDecay?: number, duration?: number, colour?: import('juggler/soundscape-kit').NoiseColour, wet?: number }} o
 * @returns {number} When it has rung out.
 */
function click(ctx, dest, o) {
  const a = burst(ctx, dest, {
    when: o.when, gain: o.gain * 6, duration: o.duration ?? 0.025, colour: o.colour ?? 'white',
    hz: o.hz, q: o.q ?? 3, lowpass: 4000, wet: o.wet,
  });
  if (o.ring === undefined) return a;
  const b = ping(ctx, dest, { when: o.when, gain: o.gain * (o.ringGain ?? 0.3), midi: o.ring, resonant: true, q: 30, decay: o.ringDecay ?? 0.08, wet: o.wet });
  return Math.max(a, b);
}

/**
 * The pump's valve: a soft tick, a little lower on the return stroke.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, hz: number, q: number, pipe: number, back?: boolean }} o
 * @returns {number} When it has rung out.
 */
export function tick(ctx, dest, o) {
  const g = o.gain * 1.33;
  return click(ctx, dest, {
    when: o.when, gain: g, hz: o.hz * (o.back ? 0.75 : 1), q: o.q, colour: 'pink', duration: 0.035,
    ring: o.pipe + (o.back ? 7 : 12), ringGain: 0.25, ringDecay: 0.1, wet: 0.2,
  });
}

/**
 * A piston's chuff: a breath of steam falling through the mids, over a soft thump.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, hz?: number, wet?: number }} o
 * @returns {number} When it has rung out.
 */
export function chuff(ctx, dest, o) {
  const g = o.gain * 1.15;
  const hz = o.hz ?? 520;
  const a = burst(ctx, dest, {
    when: o.when, gain: g * 2.2, duration: 0.24, attack: 0.018, release: 0.16, colour: 'pink',
    hz, toHz: hz * 0.55, q: 0.9, lowpass: 1800, wet: o.wet ?? 0.25,
  });
  const b = thump(ctx, dest, { when: o.when, gain: g * 0.45, hz: 62, decay: 0.18, body: 0.5, wet: o.wet ?? 0.25 });
  return Math.max(a, b);
}

/**
 * One click of a ratchet: dry, with a glint of metal.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, pipe: number }} o
 * @returns {number} When it has rung out.
 */
export function ratchet(ctx, dest, o) {
  const g = o.gain * 0.65;
  return click(ctx, dest, { when: o.when, gain: g, hz: 2000, q: 4, duration: 0.018, ring: o.pipe + 19, ringGain: 0.35, ringDecay: 0.05, wet: 0.15 });
}

/**
 * Chain paying out through a winch: `n` link clicks that speed up, over the
 * drum's rumble. It lasts under a second, so a run begun in `advance` ends
 * inside the room's spread.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, pipe: number, n: number, rng: SoundRng }} o
 * @returns {number} When the last link starts (its run's length is `that - when`).
 */
export function winch(ctx, dest, o) {
  const g = o.gain * 0.52;
  let t = o.when;
  let gap = 0.11;
  for (let k = 0; k < o.n; k++) {
    click(ctx, dest, {
      when: t, gain: g * (0.75 + 0.25 * (k % 2)), hz: 1500 + 300 * (k % 3), q: 3, duration: 0.02,
      ring: o.pipe + (k % 2 ? 12 : 7), ringGain: 0.3, ringDecay: 0.06, wet: 0.15,
    });
    t += gap * o.rng.range(0.9, 1.1);
    gap = Math.max(0.045, gap * 0.86);
  }
  burst(ctx, dest, { when: o.when, gain: g * 1.4, duration: t - o.when + 0.1, attack: 0.08, release: 0.1, colour: 'brown', hz: 180, q: 0.8, lowpass: 400, wet: 0.15 });
  return t;
}

/**
 * The radio room behind a bulkhead: shortwave crackle and a carrier whistle,
 * all of it muffled, under a second long.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, whistle: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function radio(ctx, dest, o) {
  const g = o.gain * 0.72;
  const { rng } = o;
  let end = o.when;
  const n = rng.int(7, 12);
  for (let k = 0; k < n; k++) {
    const at = o.when + rng.range(0, 0.85);
    end = Math.max(end, burst(ctx, dest, {
      when: at, gain: g * 4 * rng.range(0.35, 1), duration: rng.range(0.01, 0.03), hz: rng.range(900, 1700), q: 1.2, lowpass: 1800, wet: 0.35,
    }));
  }
  end = Math.max(end, ping(ctx, dest, { when: o.when + rng.range(0, 0.2), gain: g * 0.45, midi: o.whistle, attack: 0.18, decay: 0.8, drop: 0.04, dropTime: 0.8, wet: 0.35 }));
  return end;
}

/**
 * A radio blip: one short beep through the static.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, whistle: number }} o
 * @returns {number} When it has rung out.
 */
export function blip(ctx, dest, o) {
  const g = o.gain * 0.79;
  const a = ping(ctx, dest, { when: o.when, gain: g * 0.8, midi: o.whistle, attack: 0.01, decay: 0.18, wet: 0.3 });
  const b = burst(ctx, dest, { when: o.when, gain: g * 2.5, duration: 0.05, hz: 1300, q: 1.2, lowpass: 1800, wet: 0.3 });
  return Math.max(a, b);
}

/**
 * A wrench on pipework: one metallic clank at the desk's pipe pitch.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number, wet?: number }} o
 * @returns {number} When it has rung out.
 */
export function clank(ctx, dest, o) {
  const g = o.gain * 0.84;
  const a = strike(ctx, dest, { when: o.when, midi: o.midi, vel: g * 0.85, timbre: PIPE, wet: o.wet ?? 0.3 });
  const b = burst(ctx, dest, { when: o.when, gain: g * 1.6, duration: 0.015, hz: 2400, q: 2, lowpass: 4000, wet: o.wet ?? 0.3 });
  return Math.max(a, b);
}

/**
 * Steam through a valve: band-passed hiss, soft in and out.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, duration: number, attack?: number, hz?: number }} o
 * @returns {number} When it has rung out.
 */
export function hiss(ctx, dest, o) {
  const g = o.gain * 1.36;
  return burst(ctx, dest, {
    when: o.when, gain: g * 2.4, duration: o.duration, attack: o.attack ?? 0.06, release: o.duration * 0.6,
    colour: 'pink', hz: o.hz ?? 2300, q: 0.8, lowpass: 3800, wet: 0.3,
  });
}

/**
 * A turbine spinning up: a whine rising two octaves to `to`, settling, fading.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, to: number }} o
 * @returns {number} When it has rung out.
 */
export function whine(ctx, dest, o) {
  const g = o.gain * 1.9;
  const tone = hold(ctx, dest, { when: o.when, midis: [o.to - 24], level: g * 0.5, attack: 1.2, wave: 'sine', detuneCents: 5, lowpass: 2400, wet: 0.4 });
  tone.glide(0, o.to, o.when + 0.1, 2.4);
  tone.release(o.when + 3, 2.2);
  return o.when + 3 + 2.2 * 1.2;
}

/**
 * A hollow knock on a pipe: the pipe rings low over a thump.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, pipe: number, wet?: number }} o
 * @returns {number} When it has rung out.
 */
export function knock(ctx, dest, o) {
  const g = o.gain * 1.13;
  const a = ping(ctx, dest, { when: o.when, gain: g * 0.7, midi: o.pipe, resonant: true, q: 18, decay: 0.55, wet: o.wet ?? 0.4 });
  const b = thump(ctx, dest, { when: o.when, gain: g * 0.6, hz: 80, decay: 0.2, body: 0.7, wet: o.wet ?? 0.4 });
  return Math.max(a, b);
}

/**
 * A press: a low groan as the pressure builds, then the heavy thunk. Under a
 * second to the thunk.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, pipe: number }} o
 * @returns {number} When it has rung out.
 */
export function press(ctx, dest, o) {
  const g = o.gain * 0.68;
  const low = o.pipe - 12;
  const groan = hold(ctx, dest, { when: o.when, midis: [low], level: g * 0.5, attack: 0.5, wave: 'sawtooth', beat: 1.3, lowpass: 520, wet: 0.35 });
  groan.glide(0, low + 1, o.when + 0.1, 0.8);
  groan.release(o.when + 0.8, 0.25);
  const at = o.when + 0.85;
  const a = thump(ctx, dest, { when: at, gain: g, hz: 55, drop: 0.45, decay: 0.35, body: 0.8, wet: 0.4 });
  const b = strike(ctx, dest, { when: at + 0.005, midi: low, vel: g * 0.25, timbre: PIPE, decayScale: 0.5, wet: 0.4 });
  return Math.max(a, b);
}

/**
 * A starter motor: `n` cranks, then it catches. Under a second to the catch.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, n: number }} o
 * @returns {number} When it has rung out.
 */
export function crank(ctx, dest, o) {
  for (let k = 0; k < o.n; k++) {
    burst(ctx, dest, {
      when: o.when + k * 0.28, gain: o.gain * 2.6 * (0.8 + 0.1 * k), duration: 0.2, attack: 0.03, release: 0.08,
      colour: 'pink', hz: 260, toHz: 520, q: 2.5, lowpass: 1500, wet: 0.25,
    });
  }
  const at = o.when + o.n * 0.28;
  return Math.max(
    thump(ctx, dest, { when: at, gain: o.gain * 0.8, hz: 65, decay: 0.22, body: 0.6, wet: 0.3 }),
    chuff(ctx, dest, { when: at + 0.02, gain: o.gain * 0.7 }),
  );
}

/**
 * The pump winding down: ticks spreading out and falling in pitch over a
 * hum that sags, about two seconds.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, hz: number, q: number, pipe: number }} o
 * @returns {number} When it has rung out.
 */
export function windDown(ctx, dest, o) {
  let t = o.when;
  let gap = 0.32;
  let end = t;
  for (let k = 0; k < 5; k++) {
    const hz = o.hz * 0.84 ** k;
    end = Math.max(end, tick(ctx, dest, { when: t, gain: o.gain * (1 - 0.12 * k), hz, q: o.q, pipe: o.pipe - k, back: k % 2 === 1 }));
    end = Math.max(end, chuff(ctx, dest, { when: t, gain: o.gain * 0.5 * (1 - 0.15 * k), hz: 520 * 0.85 ** k, wet: 0.35 }));
    t += gap;
    gap *= 1.32;
  }
  const hum = hold(ctx, dest, { when: o.when, midis: [o.pipe - 12], level: o.gain * 0.35, attack: 0.3, wave: 'triangle', lowpass: 700, wet: 0.35 });
  hum.glide(0, o.pipe - 17, o.when + 0.2, 2.2);
  hum.release(o.when + 1.6, 1);
  return Math.max(end, o.when + 1.6 + 1.25);
}

/**
 * The bed's opening valve: hiss as steam goes in, over a soft valve thump.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, hissGain: number }} o
 * @returns {number} When it has rung out.
 */
export function valveOpen(ctx, dest, o) {
  const g = o.gain * 0.77;
  return Math.max(
    thump(ctx, dest, { when: o.when, gain: g, hz: 70, decay: 0.2, body: 0.7, wet: 0.3 }),
    hiss(ctx, dest, { when: o.when + 0.03, gain: o.hissGain, duration: 0.9, attack: 0.08 }),
  );
}

/**
 * A valve closing: the hiss cut short by a thump.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number }} o
 * @returns {number} When it has rung out.
 */
export function valveClose(ctx, dest, o) {
  const g = o.gain * 0.69;
  hiss(ctx, dest, { when: o.when, gain: g * 0.6, duration: 0.16, attack: 0.03 });
  return thump(ctx, dest, { when: o.when + 0.14, gain: g, hz: 75, decay: 0.2, body: 0.8, wet: 0.3 });
}

/**
 * A blown gasket: a pop and a sputter of hiss.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function gasket(ctx, dest, o) {
  const { rng } = o;
  let end = thump(ctx, dest, { when: o.when, gain: o.gain * 0.7, hz: 90, decay: 0.12, body: 0.8, wet: 0.3 });
  let t = o.when + 0.04;
  const n = rng.int(7, 10);
  for (let k = 0; k < n; k++) {
    const d = rng.range(0.03, 0.12);
    end = Math.max(end, hiss(ctx, dest, { when: t, gain: o.gain * rng.range(0.45, 0.9) * (1 - k / (n + 3)), duration: d, attack: 0.01, hz: rng.range(1800, 2800) }));
    t += d * rng.range(0.6, 1.4);
  }
  return end;
}

/**
 * Sonar: two pings round 900 Hz falling slightly, each with a shimmering tail.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function sonar(ctx, dest, o) {
  const hz = mtof(o.midi);
  let end = o.when;
  for (const [dt, a] of /** @type {[number, number][]} */ ([[0, 1], [1.5, 0.8]])) {
    const when = o.when + dt;
    const g = o.gain * a;
    end = Math.max(
      end,
      ping(ctx, dest, { when, gain: g * 0.6, hz, attack: 0.008, decay: 2.4, drop: 0.025, dropTime: 1.5, wet: 0.9 }),
      ping(ctx, dest, { when, gain: g * 0.3, hz: hz * 1.0035, attack: 0.008, decay: 2.2, drop: 0.025, dropTime: 1.5, wet: 0.9 }),
      ping(ctx, dest, { when, gain: g * 0.08, hz: hz * 2.01, attack: 0.008, decay: 0.7, wet: 0.9 }),
    );
  }
  return end;
}

/**
 * The engine-order telegraph's double bell: ding-ding, each with the
 * clapper's click before it.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function telegraph(ctx, dest, o) {
  const g = o.gain * 0.88;
  let end = o.when;
  for (const [dt, a] of /** @type {[number, number][]} */ ([[0, 1], [0.2, 0.85]])) {
    burst(ctx, dest, { when: o.when + dt, gain: g * 0.5, duration: 0.012, hz: 3000, q: 2, lowpass: 4000, wet: 0.5 });
    end = Math.max(end, strike(ctx, dest, { when: o.when + dt + 0.004, midi: o.midi, vel: g * a * 0.8, timbre: GONG, wet: 0.5 }));
  }
  return end;
}

/**
 * The telegraph's handle clunking home: a latch's click, then its thump.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, pipe: number }} o
 * @returns {number} When it has rung out.
 */
export function clunk(ctx, dest, o) {
  const g = o.gain * 0.57;
  burst(ctx, dest, { when: o.when, gain: g * 1.8, duration: 0.05, hz: 900, q: 1.5, lowpass: 2500, wet: 0.3 });
  strike(ctx, dest, { when: o.when + 0.06, midi: o.pipe - 5, vel: g * 0.3, timbre: PIPE, decayScale: 0.3, wet: 0.3 });
  return thump(ctx, dest, { when: o.when + 0.06, gain: g, hz: 75, decay: 0.18, body: 0.8, wet: 0.3 });
}

/**
 * The ship's bell, struck twice, softly.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function shipsBell(ctx, dest, o) {
  const g = o.gain * 0.82;
  return Math.max(
    strike(ctx, dest, { when: o.when, midi: o.midi, vel: g * 0.8, timbre: SHIP_BELL, wet: 0.5 }),
    strike(ctx, dest, { when: o.when + 0.5, midi: o.midi, vel: g * 0.68, timbre: SHIP_BELL, wet: 0.5 }),
  );
}

/**
 * A low two-tone horn, softened: a reedy fifth falling to the fourth below,
 * once.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number }} o
 * @returns {number} When it has rung out.
 */
export function horn(ctx, dest, o) {
  const g = o.gain * 2.5;
  const tone = (/** @type {number} */ at, /** @type {number} */ midi, /** @type {number} */ len, /** @type {number} */ fall) => {
    const h = hold(ctx, dest, { when: at, midis: [midi], level: g * 0.5, attack: 0.12, wave: 'sawtooth', detuneCents: 6, lowpass: 750, wet: 0.45 });
    h.release(at + len, fall);
    return h;
  };
  tone(o.when, 50, 0.55, 0.2);
  const low = tone(o.when + 0.62, 45, 0.85, 0.6);
  low.glide(0, 44.6, o.when + 1.1, 0.5);
  return o.when + 0.62 + 0.85 + 0.6 * 1.2;
}

/**
 * Engine knock: irregular thuds and a pipe's groan, thicker with strain.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, strain: number, pipe: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function engineKnock(ctx, dest, o) {
  const g = o.gain * 0.83;
  const { rng } = o;
  const n = Math.max(3, Math.min(7, 2 + Math.round(o.strain)));
  let t = o.when;
  let end = t;
  for (let k = 0; k < n; k++) {
    end = Math.max(end, thump(ctx, dest, { when: t, gain: g * rng.range(0.6, 1), hz: rng.range(55, 75), decay: 0.2, body: 0.7, wet: 0.3 }));
    t += rng.range(0.12, 0.42) * (5 / (n + 2));
  }
  const low = o.pipe - 12;
  const groan = hold(ctx, dest, { when: o.when + 0.15, midis: [low], level: g * 0.3, attack: 0.3, wave: 'sawtooth', beat: 2.1, lowpass: 600, wet: 0.35 });
  groan.glide(0, low - 1.5, o.when + 0.3, 1);
  groan.release(o.when + 1.2, 0.5);
  return Math.max(end, o.when + 1.2 + 0.65);
}

/**
 * Pressure building: a swell of air whose band opens upward, then lets go.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number }} o
 * @returns {number} When it has rung out.
 */
export function swell(ctx, dest, o) {
  const g = o.gain * 1.45;
  const air = hold(ctx, dest, { when: o.when, midis: [], level: g * 1.5, attack: 1.2, noise: 'pink', lowpass: 400, highpass: 150, wet: 0.4 });
  air.filter(1100, o.when + 0.1, 1.2);
  air.release(o.when + 1.4, 0.8);
  return o.when + 1.4 + 1;
}
