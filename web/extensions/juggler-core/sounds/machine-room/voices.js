//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import { burst, ping, strike, hold, thump, tone, mtof } from 'juggler/soundscape-kit';

/**
 * The Machine room's sounds, each one part of a 1960s–70s computer room:
 * front-panel bleeps, relays, a teleprinter's typebars and carriage, tape
 * drives, disk heads, a card punch, an acoustic coupler, a line printer, the
 * terminal bell and the console's chime. Every one takes the gain it should
 * peak at (measured at 48 kHz, so `gain` is the voice's peak, not its
 * filter's input) and returns when it has rung out. The performer
 * (`performer.js`) decides which plays when.
 *
 * Every mechanical click has a body under it (a band of dark noise a few
 * hundred hertz up, which small speakers play) and no edge faster than the
 * kit's attack; every noise is lowpassed below 4.5 kHz. Every pitched voice is
 * a sine, a triangle or a lowpassed band-limited square in the shared key.
 * @module extensions/juggler-core/sounds/machine-room/voices
 */

/** @typedef {import('juggler/soundscape-kit').Dest} Dest */
/** @typedef {import('juggler/soundscape').SoundRng} SoundRng */

/**
 * A relay's character: the band its contacts click in and the note its
 * armature rings at (MIDI, in the key).
 * @typedef {{ hz: number, q: number, ring: number }} Relay
 */

/**
 * The terminal bell: a small steel gong, bright, short, with a little shimmer.
 * @type {import('juggler/soundscape-kit').Timbre}
 */
const BEL = { attack: 0.006, decay: 1.6, partials: [[1, 1, 1], [2.32, 0.28, 0.5], [3.95, 0.07, 0.3]] };

/**
 * A mechanical click: a short band of noise for the contact, and a band of
 * dark noise under it for the body.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, hz: number, q?: number, body?: number, bodyHz?: number, duration?: number, bodyDuration?: number, wet?: number }} o
 * @returns {number} When it has rung out.
 */
function click(ctx, dest, o) {
  const a = burst(ctx, dest, {
    when: o.when, gain: o.gain * 3.2, duration: o.duration ?? 0.014, colour: 'white', hz: o.hz, q: o.q ?? 2.5,
    lowpass: 4500, wet: o.wet,
  });
  if (!o.body) return a;
  const b = burst(ctx, dest, {
    when: o.when, gain: o.gain * o.body * 6.5, duration: o.bodyDuration ?? 0.045, release: (o.bodyDuration ?? 0.045) * 0.7,
    colour: 'pink', hz: o.bodyHz ?? 360, q: 1.5, lowpass: 1500, wet: o.wet,
  });
  return Math.max(a, b);
}

/**
 * A front-panel bleep: a short soft note, a triangle or a lowpassed square.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number, wave?: 'triangle'|'square', length?: number }} o
 * @returns {number} When it has rung out.
 */
export function bleep(ctx, dest, o) {
  const square = o.wave === 'square';
  return tone(ctx, dest, {
    when: o.when, gain: o.gain * (square ? 0.86 : 1), midi: o.midi, wave: o.wave ?? 'triangle', duration: o.length ?? 0.07,
    attack: 0.012, release: 0.09, lowpass: square ? 1900 : undefined, wet: 0.25,
  });
}

/**
 * A relay pulling in: the contacts' click, the armature's ring, a small body;
 * `heavy`, a big contactor's clunk with a thump under it.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, relay: Relay, heavy?: boolean }} o
 * @returns {number} When it has rung out.
 */
export function relay(ctx, dest, o) {
  const g = o.gain * (o.heavy ? 0.74 : 1.52);
  const { hz, q, ring } = o.relay;
  let end = click(ctx, dest, { when: o.when, gain: g * 0.55, hz, q, body: o.heavy ? 1 : 0.7, bodyHz: o.heavy ? 280 : 420, bodyDuration: o.heavy ? 0.07 : 0.035, wet: 0.2 });
  end = Math.max(end, ping(ctx, dest, { when: o.when, gain: g * 0.3, midi: o.heavy ? ring - 12 : ring, resonant: true, q: 25, decay: o.heavy ? 0.12 : 0.06, wet: 0.2 }));
  if (o.heavy) end = Math.max(end, thump(ctx, dest, { when: o.when, gain: g * 0.8, hz: 90, decay: 0.14, body: 0.6, bodyHz: 240, wet: 0.25 }));
  return end;
}

/**
 * One teleprinter typebar striking the platen: a woody thunk with the
 * type's click on top.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, body: number, hz?: number }} o
 * @returns {number} When it has rung out.
 */
export function clack(ctx, dest, o) {
  return click(ctx, dest, { when: o.when, gain: o.gain * 0.52, hz: o.hz ?? 2400, q: 2.2, duration: 0.012, body: 1.25, bodyHz: o.body, bodyDuration: 0.05, wet: 0.15 });
}

/**
 * A word on the teleprinter: `chars` typebars, each a little uneven.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, chars: number, rhythm: number, body: number, rng: SoundRng }} o
 * @returns {number} When the last has rung out.
 */
export function word(ctx, dest, o) {
  let t = o.when;
  let end = t;
  for (let k = 0; k < o.chars; k++) {
    end = Math.max(end, clack(ctx, dest, { when: t, gain: o.gain * o.rng.range(0.75, 1), body: o.body * o.rng.range(0.94, 1.06), hz: o.rng.range(2100, 2700) }));
    t += o.rhythm * o.rng.range(0.88, 1.12);
  }
  return end;
}

/**
 * The carriage returning: its slide, the thunk as it lands, and the line
 * feed's click.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, body: number }} o
 * @returns {number} When it has rung out.
 */
export function carriageReturn(ctx, dest, o) {
  const g = o.gain * 0.65;
  burst(ctx, dest, { when: o.when, gain: g * 1.3, duration: 0.28, attack: 0.05, release: 0.1, colour: 'pink', hz: 1100, toHz: 600, q: 1.4, lowpass: 2500, wet: 0.2 });
  const a = thump(ctx, dest, { when: o.when + 0.28, gain: g, hz: 85, decay: 0.16, body: 0.8, bodyHz: o.body * 0.8, wet: 0.25 });
  const b = clack(ctx, dest, { when: o.when + 0.4, gain: g * 0.5, body: o.body * 1.2, hz: 1800 });
  return Math.max(a, b);
}

/**
 * A motor's whir: a band of air round the motor's note and the note itself,
 * gliding from `from` to `to` over `glide` seconds, held `length` seconds,
 * then let go over `release`.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, from: number, to: number, glide: number, length: number, release: number }} o
 * @returns {number} When it has rung out.
 */
export function whir(ctx, dest, o) {
  const hz = mtof;
  const w = hold(ctx, dest, {
    when: o.when, midis: [o.from], level: o.gain * 0.5, attack: Math.min(0.12, o.glide), wave: 'triangle',
    noise: 'pink', noiseLevel: 2.2, noiseSeed: 'machine-room:whir', lowpass: hz(o.from) * 2.5, highpass: hz(o.from) * 0.6, wet: 0.25,
  });
  w.glide(0, o.to, o.when + 0.02, o.glide);
  w.filter(hz(o.to) * 2.5, o.when + 0.02, o.glide);
  w.release(o.when + o.length, o.release);
  return o.when + o.length + o.release * 1.2 + 0.05;
}

/**
 * A tape head and capstan chattering: `n` soft ticks.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, n: number, rng: SoundRng }} o
 * @returns {number} When the last tick starts.
 */
export function chatter(ctx, dest, o) {
  let t = o.when;
  for (let k = 0; k < o.n; k++) {
    click(ctx, dest, { when: t, gain: o.gain * 1.1 * o.rng.range(0.7, 1), hz: o.rng.range(1300, 1900), q: 3, body: 0.5, bodyHz: 520, bodyDuration: 0.03, wet: 0.2 });
    if (k < o.n - 1) t += o.rng.range(0.06, 0.09);
  }
  return t;
}

/**
 * A reel braking: a soft thump and the pad's brief scuff.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number }} o
 * @returns {number} When it has rung out.
 */
export function brake(ctx, dest, o) {
  const g = o.gain * 0.96;
  const a = thump(ctx, dest, { when: o.when, gain: g * 0.8, hz: 95, decay: 0.12, body: 0.8, bodyHz: 300, wet: 0.25 });
  const b = burst(ctx, dest, { when: o.when, gain: g * 1.6, duration: 0.09, attack: 0.01, colour: 'pink', hz: 750, q: 1.2, lowpass: 2000, wet: 0.25 });
  return Math.max(a, b);
}

/**
 * A disk head seeking: `n` quick ticks of the arm, over the actuator's
 * murmur. It lasts well under a second.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, n: number, rng: SoundRng, pace?: number }} o
 * @returns {number} When the last tick starts.
 */
export function seek(ctx, dest, o) {
  const { rng } = o;
  const pace = o.pace ?? 1;
  const g = o.gain * 0.81;
  let t = o.when;
  for (let k = 0; k < o.n; k++) {
    click(ctx, dest, { when: t, gain: g * rng.range(0.65, 1), hz: rng.range(1100, 1700), q: 3.5, duration: 0.011, body: 0.55, bodyHz: rng.range(480, 640), bodyDuration: 0.025, wet: 0.15 });
    if (k < o.n - 1) t += rng.range(0.028, 0.065) * pace;
  }
  burst(ctx, dest, { when: o.when, gain: g * 1.1, duration: t - o.when + 0.06, attack: 0.02, release: 0.04, colour: 'brown', hz: 240, q: 1, lowpass: 600, wet: 0.15 });
  return t;
}

/**
 * A card punch: the punch's ka-chunk, a thump with the die's click.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, body: number }} o
 * @returns {number} When it has rung out.
 */
export function punch(ctx, dest, o) {
  const g = o.gain * 0.99;
  const a = thump(ctx, dest, { when: o.when, gain: g * 0.7, hz: 78, decay: 0.08, body: 0.9, bodyHz: o.body, wet: 0.2 });
  const b = click(ctx, dest, { when: o.when + 0.012, gain: g * 0.45, hz: 1700, q: 2, duration: 0.012, wet: 0.2 });
  return Math.max(a, b);
}

/**
 * A card fed through: a soft swish of card stock.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number }} o
 * @returns {number} When it has rung out.
 */
export function cardFeed(ctx, dest, o) {
  return burst(ctx, dest, { when: o.when, gain: o.gain * 3.4, duration: 0.2, attack: 0.04, release: 0.1, colour: 'pink', hz: 1400, toHz: 800, q: 1, lowpass: 2600, wet: 0.2 });
}

/**
 * An acoustic coupler's handshake: a soft two-step warble, sine only, under a
 * breath of line noise, `length` seconds long (half a second at most).
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, from: number, to: number, length: number }} o
 * @returns {number} When it has rung out.
 */
export function chirp(ctx, dest, o) {
  const len = Math.min(0.5, o.length);
  const g = o.gain * 0.85;
  const a = tone(ctx, dest, { when: o.when, gain: g, midi: o.from, toMidi: o.to, duration: len * 0.45, attack: 0.03, release: 0.05, wet: 0.3 });
  const b = tone(ctx, dest, { when: o.when + len * 0.55, gain: g * 0.85, midi: o.to, duration: len * 0.3, attack: 0.025, release: 0.08, wet: 0.3 });
  const c = burst(ctx, dest, { when: o.when, gain: g * 0.5, duration: len, attack: 0.04, release: len * 0.4, colour: 'pink', hz: 1500, q: 0.8, lowpass: 2500, wet: 0.3 });
  return Math.max(a, b, c);
}

/**
 * A carrier blip: one short soft beep from the coupler.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function carrierBlip(ctx, dest, o) {
  return tone(ctx, dest, { when: o.when, gain: o.gain, midi: o.midi, duration: 0.06, attack: 0.015, release: 0.08, wet: 0.3 });
}

/**
 * The tail of a rewound tape flapping on its reel: `n` soft slaps, slowing.
 * Under a second.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, n: number }} o
 * @returns {number} When the last slap starts.
 */
export function flap(ctx, dest, o) {
  let t = o.when;
  let gap = 0.06;
  for (let k = 0; k < o.n; k++) {
    burst(ctx, dest, { when: t, gain: o.gain * 7.3 * (1 - k / (o.n + 2)), duration: 0.035, attack: 0.006, colour: 'pink', hz: 620, q: 1.2, lowpass: 1800, wet: 0.2 });
    if (k < o.n - 1) t += gap;
    gap = Math.min(0.15, gap * 1.18);
  }
  return t;
}

/**
 * Paper torn off the printer: a run of perforations giving way, rising.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function rip(ctx, dest, o) {
  const { rng } = o;
  const g = o.gain * 1.97;
  const n = rng.int(8, 11);
  let t = o.when;
  let end = t;
  for (let k = 0; k < n; k++) {
    end = Math.max(end, burst(ctx, dest, {
      when: t, gain: g * 2.4 * rng.range(0.6, 1), duration: rng.range(0.025, 0.04), attack: 0.006,
      colour: 'pink', hz: 1300 + 1100 * (k / n), q: 1.6, lowpass: 3500, wet: 0.2,
    }));
    t += rng.range(0.022, 0.034);
  }
  return Math.max(end, burst(ctx, dest, { when: o.when, gain: g * 0.8, duration: t - o.when + 0.08, attack: 0.03, colour: 'pink', hz: 1800, q: 0.8, lowpass: 3500, wet: 0.2 }));
}

/**
 * A short, low buzzer: two lowpassed squares a few hertz apart, so it rasps.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number, length: number }} o
 * @returns {number} When it has rung out.
 */
export function buzzer(ctx, dest, o) {
  const hz = mtof(o.midi);
  const g = o.gain * 0.51;
  const common = { when: o.when, wave: /** @type {const} */ ('square'), duration: o.length, attack: 0.015, release: 0.06, lowpass: hz * 4, wet: 0.25 };
  return Math.max(
    tone(ctx, dest, { ...common, gain: g, hz }),
    tone(ctx, dest, { ...common, gain: g * 0.7, hz: hz + 2.5 }),
  );
}

/**
 * The terminal bell (BEL), rung twice.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function terminalBell(ctx, dest, o) {
  const g = o.gain * 0.78;
  let end = o.when;
  for (const [dt, a] of /** @type {[number, number][]} */ ([[0, 1], [0.34, 0.82]])) {
    burst(ctx, dest, { when: o.when + dt, gain: g * a * 0.35, duration: 0.012, hz: 2800, q: 2, lowpass: 4500, wet: 0.3 });
    end = Math.max(end, strike(ctx, dest, { when: o.when + dt + 0.003, midi: o.midi, vel: g * a, timbre: BEL, wet: 0.3 }));
  }
  return end;
}

/**
 * The operator-attention chime: three console tones climbing, soft-edged.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midis: number[] }} o
 * @returns {number} When it has rung out.
 */
export function consoleChime(ctx, dest, o) {
  const g = o.gain * 0.86;
  let end = o.when;
  o.midis.forEach((midi, k) => {
    end = Math.max(end, tone(ctx, dest, {
      when: o.when + k * 0.2, gain: g * (k === o.midis.length - 1 ? 1 : 0.85), midi, wave: 'triangle',
      duration: k === o.midis.length - 1 ? 0.3 : 0.13, attack: 0.015, release: k === o.midis.length - 1 ? 0.5 : 0.18, wet: 0.35,
    }));
  });
  return end;
}

/**
 * The bleeps freezing: one soft held note that fades away over six seconds.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, midi: number }} o
 * @returns {number} When it has rung out.
 */
export function frozen(ctx, dest, o) {
  return tone(ctx, dest, { when: o.when, gain: o.gain, midi: o.midi, wave: 'triangle', duration: 0.25, attack: 0.03, release: 6, wet: 0.3 });
}

/**
 * The line printer's flourish: two lines hammered out fast, then the paper
 * feeding. About a second and a half.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function printer(ctx, dest, o) {
  const { rng } = o;
  const g = o.gain * 1.24;
  let end = o.when;
  for (const start of [0, 0.5]) {
    const n = rng.int(11, 15);
    let t = o.when + start;
    for (let k = 0; k < n; k++) {
      end = Math.max(end, click(ctx, dest, { when: t, gain: g * 0.5 * rng.range(0.7, 1), hz: rng.range(1200, 1700), q: 2.5, duration: 0.012, body: 0.9, bodyHz: 330, bodyDuration: 0.03, wet: 0.2 }));
      t += rng.range(0.022, 0.028);
    }
  }
  const feed = o.when + 1;
  burst(ctx, dest, { when: feed, gain: g * 1.6, duration: 0.32, attack: 0.04, release: 0.12, colour: 'pink', hz: 700, toHz: 420, q: 1.2, lowpass: 1800, wet: 0.25 });
  return Math.max(end, thump(ctx, dest, { when: feed + 0.3, gain: g * 0.5, hz: 90, decay: 0.12, body: 0.7, bodyHz: 260, wet: 0.25 }));
}

/**
 * Disk thrashing: bursts of frantic seeks, closer together and more of them
 * with `strain`, with the actuator slamming its stop now and then. Under
 * two and a half seconds.
 * @param {BaseAudioContext} ctx
 * @param {Dest} dest
 * @param {{ when: number, gain: number, strain: number, rng: SoundRng }} o
 * @returns {number} When it has rung out.
 */
export function thrash(ctx, dest, o) {
  const { rng } = o;
  const groups = Math.max(3, Math.min(7, 2 + Math.round(o.strain)));
  const span = 2.2 / groups;
  let end = o.when;
  for (let k = 0; k < groups; k++) {
    const at = o.when + k * span + rng.range(0, span * 0.3);
    end = Math.max(end, seek(ctx, dest, { when: at, gain: o.gain * rng.range(0.75, 1), n: rng.int(5, 9), rng, pace: 0.55 }) + 0.05);
    if (k % 2 === 1) end = Math.max(end, thump(ctx, dest, { when: at, gain: o.gain * 0.45, hz: 80, decay: 0.08, body: 0.8, bodyHz: 380, wet: 0.15 }));
  }
  return end;
}
