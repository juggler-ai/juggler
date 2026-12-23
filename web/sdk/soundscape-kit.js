//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The soundscape kit: everything a soundscape (`juggler/soundscape`) has in
 * common with every other, so that one is only its mapping from activity to
 * sound. Sound primitives, recordings with synthesised stand-ins, the shared
 * key, the shared levels, and the manners every soundscape must keep (the
 * call's recalls, and the liveness rule).
 *
 * Every helper is offline-renderable, like the soundscape it serves: it
 * schedules only at the times it is given, never reads `currentTime`, and
 * connects only to the destination it is handed, never `ctx.destination`.
 *
 * **The rules this kit keeps for you.** Pitched voices fold down to at most
 * {@link MAX_HZ} (fundamental), drop any partial above {@link PARTIAL_CAP}, and
 * never attack faster than {@link MIN_ATTACK}; every noise source is lowpassed
 * at or below {@link NOISE_CAP}. Levels come from {@link LEVELS}. Pitched
 * material is in the shared key, D ({@link KEY_PC}), so desks never clash.
 *
 * **Liveness.** While a desk's agent loop runs ({@link isRunning}: every state
 * but `waiting` and `idle`) it is never silent for longer than
 * {@link LIVENESS_GAP} seconds, or {@link STALLED_GAP} while stalled; nothing is
 * held for the whole of a state. {@link createPacer} keeps that for you: give
 * it a step that plays one mark and says when the next is due, and it calls
 * the step soon enough, and stops while the desk waits or idles. Waiting on
 * the user is silent once the call's {@link RECALLS} recalls have played
 * ({@link createRecaller}).
 *
 * ```javascript
 * import Soundscape from 'juggler/soundscape';
 * import { LEVELS, level, routeInto, makeRoom, strike, burst, scaleNotes,
 *   SCALES, createPacer, createRecaller, sampleOr } from 'juggler/soundscape-kit';
 *
 * export default class TickSoundscape extends Soundscape {
 *   static MANIFEST = { id: 'tick', name: 'Tick', version: '1.0.0',
 *     description: 'A soft tick while agents work, a bell when one needs you', gestures: [] };
 *   static SAMPLES = { bell: new URL('./tick/bell.webm', import.meta.url).href };
 *
 *   createEnsemble(host) {
 *     const { ctx } = host;
 *     const room = makeRoom(ctx, { size: 1.5, seed: 'tick' });
 *     const bell = sampleOr(host, 'bell', (dest, o) =>
 *       strike(ctx, dest, { when: o.when, midi: 74, vel: o.gain, timbre: 'bell', wet: 0.4 }));
 *     const desks = new Set();
 *     return {
 *       createPerformer(seed, { buses }) {
 *         const tex = routeInto(buses.texture, room);
 *         const sig = routeInto(buses.signal, room);
 *         const notes = scaleNotes(SCALES.pentatonic, 62, 74);
 *         const r = host.rng(`tick:${seed}`);
 *         const pacer = createPacer({ step: (t) => {
 *           strike(ctx, tex, { when: t, midi: r.pick(notes), vel: level('colour'), timbre: 'wood' });
 *           return t + r.range(5, 7);
 *         } });
 *         const recaller = createRecaller({ play: (when, n) => bell(sig, { when, gain: level(n ? 'quiet' : 'call') }) });
 *         const desk = { pacer, recaller };
 *         desks.add(desk);
 *         return {
 *           setState: (state, when) => { pacer.set(state, when); if (state !== 'waiting') recaller.cancel(); },
 *           gesture() {},
 *           signal: (kind, when, detail) => {
 *             if (kind === 'call' && (detail === 'question' || detail === 'approval')) recaller.call(when, detail);
 *             if (kind === 'answered') recaller.cancel();
 *           },
 *           setLevels() {},
 *           restore: (snap, when) => { recaller.cancel(); pacer.set(snap.state, when); },
 *           dispose: () => { desks.delete(desk); tex.dispose(); sig.dispose(); },
 *         };
 *       },
 *       advance(until) {
 *         for (const { pacer, recaller } of desks) { recaller.tick(until); pacer.tick(until); }
 *       },
 *       roomChanged() {},
 *       dispose() {},
 *     };
 *   }
 * }
 * ```
 *
 * Reference — numbers and pitch:
 * - `dbToGain(db) → number`, `mtof(midi) → Hz`
 * - `clampHz(hz) → Hz` folds a fundamental down by octaves to ≤ `MAX_HZ`;
 *   `clampNoiseHz(hz) → Hz` caps a noise filter at `NOISE_CAP`
 * - `LEVELS` — dB peaks by class; `level(cls, extraDb?) → gain`
 * - `PEAK_LIMITS` — the most one desk may peak on each bus, in dBFS
 * - `KEY_PC`, `SCALES`, `CHORDS`, `pcOf(x)`, `rootPc(chord)`,
 *   `midiAtOrAbove(pc, lo)`, `nearest(pc, centre)`, `notesIn(pcs, lo, hi)`,
 *   `scaleNotes(scale, lo, hi)`, `melodicPcs(chord, suspended)`,
 *   `deskRegister(rng, options) → number[]`, `relation(seed, options)`
 * - `rngFromSeed(seed) → SoundRng` — the kit's own seeded stream
 *
 * Reference — sound (each takes a {@link Dest}: an `AudioNode`, or a route's
 * `{dry, wet}`; each returns when it has rung out, or a handle):
 * - `gain(ctx, v?) → GainNode`, `holdParam(param, at)`
 * - `noise(ctx, colour?, options?) → AudioBuffer` — white | pink | brown, seeded, cached
 * - `burst(ctx, dest, options) → end` — filtered noise with an envelope
 * - `ping(ctx, dest, options) → end` — a sine falling in pitch, or a resonant click
 * - `thump(ctx, dest, options) → end` — a low falling sine with a body small speakers play
 * - `tone(ctx, dest, options) → end` — a short held note (a beep, a buzzer), band-limited in any shape
 * - `strike(ctx, dest, options) → end` — a partial-based struck note (`TIMBRES`)
 * - `hold(ctx, dest, options) → HeldTone` — sustained tones, drones and noise washes
 * - `lfo(ctx, param, options) → Lfo` — a slow swing on a parameter (a chug, a wandering filter)
 * - `wander(ctx, param, options) → Lfo` — a seeded random swing on a parameter (water's surges, a gust)
 * - `makeRoom(ctx, options) → AudioBuffer` — a generated impulse response
 * - `routeInto(bus, room, options?) → Route` — dry plus a reverb send into one bus
 *
 * Reference — recordings:
 * - `play(buffer, dest, options) → Voice` — a loop's speed and gain can follow the room (`rate`, `level`)
 * - `sampleOr(host, slot, synth) → (dest, options) => Voice`
 *
 * Reference — manners:
 * - `RUNNING_STATES`, `isRunning(state)`, `LIVENESS_GAP`, `STALLED_GAP`
 * - `RECALLS`, `RECALL_EVERY`, `createRecaller(options) → Recaller`
 * - `createPacer(options) → Pacer`
 *
 * Reference — checking:
 * - `checkSoundscape(Class, options?) → Promise<SoundscapeCheck>` — renders
 *   the soundscape offline against the rules above and every other one the
 *   host checks, and lists each one it breaks in plain words. The Soundscape
 *   Lab's Check button runs it; so can your own test.
 * @module sdk/soundscape-kit
 */

import { extractErrorMessage } from './lib/error-utils.js';
import { formatList, formatNumber, t } from './lib/i18n.js';
import { loadSamples, SOUND_SIGNALS, SOUND_STATES, SOUND_TOOL_CATEGORIES } from './soundscape.js';

// ============================================================================
// Numbers
// ============================================================================

/** Highest fundamental a pitched voice may sound, in Hz. */
export const MAX_HZ = 1800;
/** Highest partial a pitched voice may sound, in Hz. */
export const PARTIAL_CAP = 5000;
/** Fastest attack, in seconds. */
export const MIN_ATTACK = 0.005;
/** Highest cutoff of any noise source's lowpass, in Hz. */
export const NOISE_CAP = 5000;

/**
 * @param {number} db - Level in dB.
 * @returns {number} Linear gain.
 */
export const dbToGain = (db) => 10 ** (db / 20);

/**
 * @param {number} m - MIDI note (fractional allowed).
 * @returns {number} Frequency in Hz.
 */
export const mtof = (m) => 440 * 2 ** ((m - 69) / 12);

/**
 * Fold a frequency down by octaves until it is inside the band.
 * @param {number} hz - Frequency.
 * @returns {number} Frequency at most {@link MAX_HZ}.
 */
export function clampHz(hz) {
  let f = hz;
  while (f > MAX_HZ) f /= 2;
  return f;
}

/**
 * @param {number} hz - A noise filter's cutoff.
 * @returns {number} The cutoff, at most {@link NOISE_CAP}.
 */
export const clampNoiseHz = (hz) => Math.min(NOISE_CAP, Math.max(20, hz));

/**
 * One voice's peak level before the room, in dB, by what it is for. Every
 * soundscape takes its levels from here, so each is as loud as the others:
 * calls loudest, other signals next, gestures and texture well below, colour
 * (sparse decoration, the quietest marks) below that, the room's bed lowest.
 */
export const LEVELS = Object.freeze({
  /** The call: someone is wanted. */
  call: -13,
  /** An entry cue that announces a long stretch of work (a run starting). */
  enter: -15,
  /** Every other signal: done, failed, stalled, frustrated. */
  signal: -20,
  /** Recalls, a cancelled turn, an answered call. */
  quiet: -23,
  /** Tool figures. */
  gesture: -25,
  /** Continuous work sound. */
  texture: -25,
  /** Sparse decoration: the faintest marks of work. */
  colour: -28,
  /** Very faint colour: a hum under a call. */
  faint: -32,
  /** The room's bed. */
  bed: -34,
});

/** @typedef {keyof typeof LEVELS} LevelClass */

/**
 * @param {LevelClass} cls - What the voice is for.
 * @param {number} [extraDb] - An adjustment in dB.
 * @returns {number} Linear peak gain for a voice of that class.
 */
export const level = (cls, extraDb = 0) => dbToGain(LEVELS[cls] + extraDb);

/**
 * The most one desk may peak on each bus, in dBFS, measured where the bus
 * enters the room (before the room's crowd scaling, ducking and limiter). The
 * shared conformance test holds every shipped soundscape to these; they are
 * {@link LEVELS} plus the headroom chords and reverb tails need.
 */
export const PEAK_LIMITS = Object.freeze({ texture: -9, gesture: -11, signal: -2, bed: -22 });

// ============================================================================
// Randomness
// ============================================================================

/**
 * A seeded stream of numbers, for helpers that need their own (noise). A
 * soundscape uses `host.rng` instead, which is the same shape.
 * @param {string} seed - Any string.
 * @returns {import('./soundscape.js').SoundRng} The stream.
 */
export function rngFromSeed(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  let a = h >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** @type {import('./soundscape.js').SoundRng} */
  const rng = {
    next,
    range: (lo, hi) => lo + (hi - lo) * next(),
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (items) => /** @type {typeof items[number]} */ (items[Math.floor(next() * items.length)]),
    chance: (p) => next() < p,
    fork: (label) => rngFromSeed(`${seed}/${label}`),
  };
  return rng;
}

// ============================================================================
// Pitch
// ============================================================================

/** The shared key centre as an absolute pitch class (C = 0): D. */
export const KEY_PC = 2;

/** Scales of the shared key, as semitones above {@link KEY_PC}. */
export const SCALES = Object.freeze({
  pentatonic: Object.freeze([0, 2, 4, 7, 9]),
  major: Object.freeze([0, 2, 4, 5, 7, 9, 11]),
});

/**
 * A chord of the shared key: a root (semitones above the key) and intervals
 * above that root. `third` is the interval a suspension replaces with a fourth.
 * @typedef {{ name: string, root: number, third: number, tones: number[] }} Chord
 */

/** @typedef {'I'|'vi'|'IV'|'ii'} ChordId */

/**
 * The shared key's chords: four consonant ones, any of which fits under any desk.
 * @type {Readonly<Record<ChordId, Chord>>}
 */
export const CHORDS = Object.freeze({
  I: { name: 'Dmaj9', root: 0, third: 4, tones: [0, 4, 7, 11, 14] },
  vi: { name: 'Bm11', root: 9, third: 3, tones: [0, 3, 7, 10, 14, 17] },
  IV: { name: 'Gmaj9', root: 5, third: 4, tones: [0, 4, 7, 11, 14] },
  ii: { name: 'Em9', root: 2, third: 3, tones: [0, 3, 7, 10, 14] },
});

/**
 * A pitch class in 0..11.
 * @param {number} x - Any semitone count.
 * @returns {number} Its pitch class.
 */
export const pcOf = (x) => ((x % 12) + 12) % 12;

/**
 * Absolute pitch class of a chord's root.
 * @param {Chord} chord - The chord.
 * @returns {number} Pitch class.
 */
export const rootPc = (chord) => (KEY_PC + chord.root) % 12;

/**
 * Smallest MIDI note ≥ lo with pitch class pc.
 * @param {number} pc - Pitch class.
 * @param {number} lo - Lowest MIDI note.
 * @returns {number} MIDI note.
 */
export function midiAtOrAbove(pc, lo) {
  return lo + pcOf(pc - lo);
}

/**
 * MIDI note of pitch class pc nearest to `center`.
 * @param {number} pc - Pitch class.
 * @param {number} center - MIDI note to be near.
 * @returns {number} MIDI note.
 */
export function nearest(pc, center) {
  const up = midiAtOrAbove(pc, center);
  return up - center <= 6 ? up : up - 12;
}

/**
 * Every MIDI note in [lo, hi] whose pitch class is in pcs, ascending.
 * @param {readonly number[]} pcs - Pitch classes.
 * @param {number} lo - Lowest MIDI note.
 * @param {number} hi - Highest MIDI note.
 * @returns {number[]} MIDI notes.
 */
export function notesIn(pcs, lo, hi) {
  /** @type {number[]} */
  const out = [];
  for (let m = lo; m <= hi; m++) if (pcs.includes(pcOf(m))) out.push(m);
  return out;
}

/**
 * Every note of a scale of the shared key in [lo, hi], ascending.
 * @param {readonly number[]} scale - Semitones above the key ({@link SCALES}).
 * @param {number} lo - Lowest MIDI note.
 * @param {number} hi - Highest MIDI note.
 * @returns {number[]} MIDI notes.
 */
export function scaleNotes(scale, lo, hi) {
  return notesIn(scale.map((i) => pcOf(KEY_PC + i)), lo, hi);
}

/**
 * Pitch classes a melody may use on this chord: its tones, minus its third while suspended.
 * @param {Chord} chord - The chord.
 * @param {boolean} suspended - Whether the room is suspended.
 * @returns {number[]} Pitch classes.
 */
export function melodicPcs(chord, suspended) {
  const r = rootPc(chord);
  return chord.tones.filter((i) => !(suspended && i % 12 === chord.third)).map((i) => (r + i) % 12);
}

/**
 * A desk's own run of notes in the shared key: `count` consecutive scale
 * notes starting on one picked from [lo, hi], raised an octave per
 * `octaves`. Desks that each take one sit apart but never clash.
 * @param {import('./soundscape.js').SoundRng} rng - The desk's seeded stream.
 * @param {{ lo: number, hi: number, count?: number, scale?: readonly number[], octaves?: number }} options -
 *   Where the run may start (MIDI), how long it is (default 8), its scale
 *   (default pentatonic) and how many octaves up it moves (a sub-thread).
 * @returns {number[]} MIDI notes, ascending.
 */
export function deskRegister(rng, { lo, hi, count = 8, scale = SCALES.pentatonic, octaves = 0 }) {
  const starts = scaleNotes(scale, lo, hi);
  const first = rng.pick(starts.length ? starts : [lo]);
  return scaleNotes(scale, first, first + 36).slice(0, count).map((m) => m + 12 * octaves);
}

/**
 * How a desk relates to its parent: a sub-thread takes its material from its
 * parent's seed, smaller and higher. Derive persona choices from `material`
 * and size and register from `octaves`.
 * @param {string} seed - The desk's seed.
 * @param {{ parentSeed?: string, depth?: number }} [options] - The performer options.
 * @returns {{ material: string, own: string, depth: number, octaves: number }} The seed
 *   to derive shared material from (the parent's, for a sub-thread), the desk's
 *   own seed, its depth, and how many octaves up it sits (at most 2).
 */
export function relation(seed, { parentSeed, depth = 0 } = {}) {
  const d = parentSeed ? Math.max(1, depth) : 0;
  return { material: parentSeed ?? seed, own: seed, depth: d, octaves: Math.min(2, d) };
}

// ============================================================================
// Sound
// ============================================================================

/**
 * Where a voice goes: an `AudioNode`, or a dry input and a reverb send (a
 * {@link Route}). A null `wet` takes no send.
 * @typedef {AudioNode | { dry: AudioNode, wet: AudioNode|null }} Dest
 */

/**
 * @param {Dest} dest
 * @returns {{ dry: AudioNode, wet: AudioNode|null }} Its dry input and send.
 */
function asDest(dest) {
  return 'dry' in dest ? dest : { dry: dest, wet: null };
}

/**
 * Create a gain node at a level.
 * @param {BaseAudioContext} ctx - The context.
 * @param {number} [v] - Linear gain.
 * @returns {GainNode} The node.
 */
export function gain(ctx, v = 1) {
  const g = ctx.createGain();
  g.gain.value = v;
  return g;
}

/**
 * Freeze a parameter's automation where it stands at `at`.
 * @param {AudioParam} param - The parameter.
 * @param {number} at - Audio time.
 */
export function holdParam(param, at) {
  if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(at);
  else param.cancelScheduledValues(at);
}

/**
 * Disconnect `nodes` once `src` (the last thing to stop) has ended.
 * @param {AudioScheduledSourceNode} src - The node whose end frees the rest.
 * @param {AudioNode[]} nodes - Everything to disconnect.
 */
function disposeOnEnd(src, nodes) {
  src.onended = () => {
    for (const n of nodes) n.disconnect();
  };
}

/**
 * Connect `out` to a destination's dry input, and to its send at `wet`.
 * @param {BaseAudioContext} ctx
 * @param {AudioNode} out
 * @param {Dest} dest
 * @param {number|undefined} wet
 * @param {AudioNode[]} nodes - Gets the send, to disconnect later.
 */
function connectOut(ctx, out, dest, wet, nodes) {
  const d = asDest(dest);
  out.connect(d.dry);
  if (d.wet && wet) {
    const send = gain(ctx, wet);
    out.connect(send).connect(d.wet);
    nodes.push(send);
  }
}

/** @typedef {'white'|'pink'|'brown'} NoiseColour */

/** @type {WeakMap<BaseAudioContext, Map<string, AudioBuffer>>} */
const noiseCache = new WeakMap();

/** The sample rate at which white noise peaks at about 0.9 (see {@link noise}). */
const NOISE_REFERENCE_RATE = 48000;
/** Corner of brown noise's one-pole lowpass, in Hz. */
const BROWN_CORNER = 150;

/**
 * A buffer of seeded noise, made once per context, colour, length and seed.
 * White is flat; pink falls 3 dB an octave (warm hiss, wind, fans); brown falls
 * 6 dB an octave above 150 Hz (rumble, water, engines). Each peaks at about
 * 0.9 at 48 kHz. Its level in any band of frequencies is the same at every
 * sample rate, so a filtered burst measured in an offline render at a low rate
 * is as loud as it plays live (white noise's peak follows the rate instead:
 * about 0.45 at 11025 Hz). Loop it for anything longer.
 * @param {BaseAudioContext} ctx - The context.
 * @param {NoiseColour} [colour] - Its colour (default white).
 * @param {{ seconds?: number, seed?: string }} [options] - Length (default 2 s) and seed.
 * @returns {AudioBuffer} The noise, mono.
 */
export function noise(ctx, colour = 'white', { seconds = 2, seed = 'kit' } = {}) {
  let byCtx = noiseCache.get(ctx);
  if (!byCtx) {
    byCtx = new Map();
    noiseCache.set(ctx, byCtx);
  }
  const key = `${colour}|${seconds}|${seed}`;
  const cached = byCtx.get(key);
  if (cached) return cached;
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  const rng = rngFromSeed(`noise:${colour}:${seed}`);
  // White noise spreads its power up to half the sample rate, so its level in
  // a band falls as the rate rises: scaling it by √rate keeps the density per
  // hertz fixed. Kellet's pink filter is a function of frequency over rate
  // whose gain rises with the rate as fast as the density falls, so it takes
  // white noise unscaled. Brown is a one-pole lowpass at a fixed corner.
  const density = Math.sqrt(ctx.sampleRate / NOISE_REFERENCE_RATE);
  const pole = Math.exp((-2 * Math.PI * BROWN_CORNER) / ctx.sampleRate);
  let b0 = 0; let b1 = 0; let b2 = 0; let b3 = 0; let b4 = 0; let b5 = 0; let b6 = 0;
  let brown = 0;
  for (let i = 0; i < len; i++) {
    const w = rng.next() * 2 - 1;
    let x;
    if (colour === 'pink') {
      // Paul Kellet's refined pink filter.
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.016898;
      x = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.125;
      b6 = w * 0.115926;
    } else if (colour === 'brown') {
      brown = pole * brown + (1 - pole) * w * density;
      x = brown * 3.8;
    } else {
      x = w * density * 0.9;
    }
    d[i] = x;
  }
  byCtx.set(key, buf);
  return buf;
}

/**
 * @typedef {object} BurstOptions
 * @property {number} when - Start time.
 * @property {number} gain - Linear peak gain.
 * @property {number} [duration] - Seconds, attack to silence (default 0.2).
 * @property {number} [attack] - Seconds to peak (at least {@link MIN_ATTACK}).
 * @property {number} [release] - Seconds of the tail's fall (default 70% of the duration).
 * @property {NoiseColour} [colour] - Default white.
 * @property {BiquadFilterType} [filter] - The shaping filter (default bandpass).
 * @property {number} [hz] - Its frequency (default 1000), clamped to {@link NOISE_CAP}.
 * @property {number} [toHz] - Sweep the filter here over the burst.
 * @property {number} [q] - Its Q (default 1).
 * @property {number} [lowpass] - The final lowpass, at most {@link NOISE_CAP} (its default).
 * @property {number} [offset] - Seconds into the noise to start, so repeats differ (pick it from your rng).
 * @property {number} [rate] - Playback rate of the noise (below 1 darkens it).
 * @property {number} [wet] - Reverb send.
 */

/**
 * Filtered noise with an envelope: a breath, a scrape, a click with body, a
 * splash, a gust. Every burst is lowpassed at or below {@link NOISE_CAP}.
 * @param {BaseAudioContext} ctx - The context.
 * @param {Dest} dest - Where it goes.
 * @param {BurstOptions} o - The burst.
 * @returns {number} When it has rung out.
 */
export function burst(ctx, dest, o) {
  const duration = Math.max(MIN_ATTACK * 2, o.duration ?? 0.2);
  const attack = Math.max(MIN_ATTACK, Math.min(o.attack ?? MIN_ATTACK, duration / 2));
  const release = Math.min(o.release ?? duration * 0.7, duration - attack);
  const when = o.when;
  const end = when + duration + 0.05;
  const buf = noise(ctx, o.colour ?? 'white');
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  if (o.rate) src.playbackRate.value = o.rate;
  const shape = ctx.createBiquadFilter();
  shape.type = o.filter ?? 'bandpass';
  shape.frequency.setValueAtTime(clampNoiseHz(o.hz ?? 1000), when);
  if (o.toHz) shape.frequency.exponentialRampToValueAtTime(clampNoiseHz(o.toHz), when + duration);
  shape.Q.value = o.q ?? 1;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = clampNoiseHz(o.lowpass ?? NOISE_CAP);
  const env = ctx.createGain();
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(o.gain, when + attack);
  env.gain.setValueAtTime(o.gain, when + duration - release);
  env.gain.setTargetAtTime(0, when + duration - release, release / 4);
  /** @type {AudioNode[]} */
  const nodes = [src, shape, lp, env];
  src.connect(shape).connect(lp).connect(env);
  connectOut(ctx, env, dest, o.wet, nodes);
  src.start(when, (o.offset ?? 0) % buf.duration);
  src.stop(end);
  disposeOnEnd(src, nodes);
  return end;
}

/**
 * @typedef {object} PingOptions
 * @property {number} when - Start time.
 * @property {number} gain - Linear peak gain.
 * @property {number} [midi] - Pitch as a MIDI note (or give `hz`).
 * @property {number} [hz] - Pitch in Hz; folded into the band.
 * @property {number} [decay] - Seconds to ring (default 0.6).
 * @property {number} [drop] - How far the pitch falls, as a fraction (0.3: to 70%). Default 0.
 *   Negative rises instead (-0.5: to 150%), a bubble's bloop; keep where it rises to inside {@link MAX_HZ}.
 * @property {number} [dropTime] - Seconds the fall takes (default a quarter of the decay).
 * @property {number} [attack] - Seconds to peak (at least {@link MIN_ATTACK}).
 * @property {OscillatorType} [wave] - Default sine.
 * @property {boolean} [resonant] - A click rung through a resonant filter instead of an oscillator.
 * @property {number} [q] - The resonator's Q (default 40).
 * @property {number} [wet] - Reverb send.
 */

/**
 * A ping: a sine with a quick downward sweep (a water drop, sonar, a blip),
 * or with `resonant` a click rung through a narrow filter (a knock, a tap on
 * a pipe).
 * @param {BaseAudioContext} ctx - The context.
 * @param {Dest} dest - Where it goes.
 * @param {PingOptions} o - The ping.
 * @returns {number} When it has rung out.
 */
export function ping(ctx, dest, o) {
  const f0 = clampHz(o.hz ?? mtof(o.midi ?? 69));
  const decay = o.decay ?? 0.6;
  const attack = Math.max(MIN_ATTACK, o.attack ?? MIN_ATTACK);
  const when = o.when;
  const end = when + attack + decay + 0.05;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(o.gain, when + attack);
  env.gain.setTargetAtTime(0, when + attack, decay / 5);
  /** @type {AudioNode[]} */
  const nodes = [env];
  /** @type {AudioScheduledSourceNode} */
  let src;
  if (o.resonant) {
    const click = ctx.createBufferSource();
    click.buffer = noise(ctx, 'white', { seconds: 0.05 });
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f0;
    bp.Q.value = o.q ?? 40;
    // A narrow band passes little of a click: make it up so `gain` is the peak.
    const makeUp = gain(ctx, Math.sqrt(bp.Q.value) * 2);
    click.connect(bp).connect(makeUp).connect(env);
    nodes.push(click, bp, makeUp);
    src = click;
  } else {
    const osc = ctx.createOscillator();
    osc.type = o.wave ?? 'sine';
    osc.frequency.setValueAtTime(f0, when);
    if (o.drop) osc.frequency.setTargetAtTime(f0 * (1 - o.drop), when + attack, (o.dropTime ?? decay / 4) / 3);
    osc.connect(env);
    nodes.push(osc);
    src = osc;
  }
  connectOut(ctx, env, dest, o.wet, nodes);
  src.start(when);
  src.stop(end);
  disposeOnEnd(src, nodes);
  return end;
}

/**
 * @typedef {object} ThumpOptions
 * @property {number} when - Start time.
 * @property {number} gain - Linear peak gain of the low sine.
 * @property {number} [hz] - Its pitch (default 70), falling by `drop`.
 * @property {number} [drop] - How far it falls, as a fraction (default 0.4).
 * @property {number} [decay] - Seconds to die away (default 0.25).
 * @property {number} [attack] - Seconds to peak (default 0.006, at least {@link MIN_ATTACK}).
 * @property {number} [body] - The body's peak against the sine's (default 0.6; 0 for none).
 * @property {number} [bodyHz] - The body's centre (default three times `hz`, at least 180 Hz).
 * @property {number} [wet] - Reverb send.
 */

/**
 * A thump: a low sine falling in pitch, felt more than heard, and a short band
 * of dark noise a little higher, its body, which is what a laptop speaker
 * (nothing much below 150 Hz) actually plays. A knock on a hull, a valve
 * closing, a piston, a carriage return, a door.
 * @param {BaseAudioContext} ctx - The context.
 * @param {Dest} dest - Where it goes.
 * @param {ThumpOptions} o - The thump.
 * @returns {number} When it has rung out.
 */
export function thump(ctx, dest, o) {
  const hz = o.hz ?? 70;
  const decay = o.decay ?? 0.25;
  const attack = Math.max(MIN_ATTACK, o.attack ?? 0.006);
  const low = ping(ctx, dest, { when: o.when, gain: o.gain, hz, drop: o.drop ?? 0.4, dropTime: decay * 0.6, decay, attack, wet: o.wet });
  const body = o.body ?? 0.6;
  if (body <= 0) return low;
  // A band of pink noise peaks about 16 dB under its burst's gain (at any
  // centre: pink's density falls as fast as a constant-Q band widens). Made
  // up, so `body` is the body's peak against the sine's.
  const thud = burst(ctx, dest, {
    when: o.when, gain: o.gain * body * 6.5, duration: attack + decay * 0.7, attack, release: decay * 0.6,
    colour: 'pink', hz: o.bodyHz ?? Math.max(180, hz * 3), q: 1.4, lowpass: 1500, wet: o.wet,
  });
  return Math.max(low, thud);
}

/** @typedef {'sine'|'triangle'|'square'|'sawtooth'} ToneWave */

/** @type {WeakMap<BaseAudioContext, Map<string, PeriodicWave>>} */
const waveCache = new WeakMap();

/**
 * A classic wave shape with only the harmonics that stay at or below
 * {@link PARTIAL_CAP} for a fundamental as high as `hz`: a square, a
 * triangle or a sawtooth with nothing above the band. Made once per context,
 * shape and harmonic count.
 * @param {BaseAudioContext} ctx - The context.
 * @param {ToneWave} wave - The shape.
 * @param {number} hz - The highest fundamental it will play at.
 * @returns {PeriodicWave} The wave, peaking at about 1.
 */
function bandWave(ctx, wave, hz) {
  const n = wave === 'sine' ? 1 : Math.max(1, Math.floor(PARTIAL_CAP / hz));
  let byCtx = waveCache.get(ctx);
  if (!byCtx) {
    byCtx = new Map();
    waveCache.set(ctx, byCtx);
  }
  const key = `${wave}|${n}`;
  const cached = byCtx.get(key);
  if (cached) return cached;
  const real = new Float32Array(n + 1);
  const imag = new Float32Array(n + 1);
  for (let k = 1; k <= n; k++) {
    if (wave === 'sawtooth') imag[k] = (k % 2 ? 2 : -2) / (Math.PI * k);
    else if (k % 2 === 0) continue;
    else if (wave === 'square') imag[k] = 4 / (Math.PI * k);
    else if (wave === 'triangle') imag[k] = ((k % 4 === 1 ? 8 : -8) / (Math.PI * Math.PI * k * k));
    else imag[k] = 1;
  }
  const made = ctx.createPeriodicWave(real, imag);
  byCtx.set(key, made);
  return made;
}

/**
 * @typedef {object} ToneOptions
 * @property {number} when - Start time.
 * @property {number} gain - Linear peak gain (the wave's; a `lowpass` takes some off a square or sawtooth).
 * @property {number} [midi] - Pitch as a MIDI note (or give `hz`); folded into the band.
 * @property {number} [hz] - Pitch in Hz.
 * @property {number} [toMidi] - Glide here (MIDI, folded into the band) over the tone.
 * @property {number} [duration] - Seconds held at full level after the attack (default 0.1).
 * @property {number} [attack] - Seconds to peak (default 0.01, at least {@link MIN_ATTACK}).
 * @property {number} [release] - Seconds to fall away (default 0.1).
 * @property {ToneWave} [wave] - Default sine. Every shape is band-limited to {@link PARTIAL_CAP}.
 * @property {number} [lowpass] - A gentle lowpass (Hz), to soften a square or sawtooth.
 * @property {number} [wet] - Reverb send.
 */

/**
 * A short electronic note with a flat sustain: a beep, a front panel's
 * bleep, a console tone, a buzzer. Unlike {@link strike} it holds its level
 * and then falls away; unlike {@link hold} it is one figure, scheduled whole.
 * Its harmonics stop at {@link PARTIAL_CAP} whatever its shape, so a square
 * is never bare.
 * @param {BaseAudioContext} ctx - The context.
 * @param {Dest} dest - Where it goes.
 * @param {ToneOptions} o - The tone.
 * @returns {number} When it has rung out.
 */
export function tone(ctx, dest, o) {
  const f0 = clampHz(o.hz ?? mtof(o.midi ?? 69));
  const f1 = o.toMidi === undefined ? f0 : clampHz(mtof(o.toMidi));
  const attack = Math.max(MIN_ATTACK, o.attack ?? 0.01);
  const duration = Math.max(0, o.duration ?? 0.1);
  const release = Math.max(MIN_ATTACK, o.release ?? 0.1);
  const when = o.when;
  const fall = when + attack + duration;
  const end = fall + release * 1.5 + 0.02;
  const osc = ctx.createOscillator();
  const wave = o.wave ?? 'sine';
  if (wave === 'sine') osc.type = 'sine';
  else osc.setPeriodicWave(bandWave(ctx, wave, Math.max(f0, f1)));
  osc.frequency.setValueAtTime(f0, when);
  if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(f1, fall + release * 0.5);
  const env = ctx.createGain();
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(o.gain, when + attack);
  env.gain.setValueAtTime(o.gain, fall);
  env.gain.setTargetAtTime(0, fall, release / 4);
  /** @type {AudioNode[]} */
  const nodes = [osc, env];
  if (o.lowpass) {
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = o.lowpass;
    lp.Q.value = 0.5;
    osc.connect(lp).connect(env);
    nodes.push(lp);
  } else {
    osc.connect(env);
  }
  connectOut(ctx, env, dest, o.wet, nodes);
  osc.start(when);
  osc.stop(end);
  disposeOnEnd(osc, nodes);
  return end;
}

/**
 * A struck timbre. `partials` are [ratio, level, decayScale]; `fm` adds a
 * sine modulator whose index decays quickly, which reads as a soft strike
 * rather than a click.
 * @typedef {{ attack: number, decay: number, partials: [number, number, number][], fm?: { ratio: number, index: number, fall: number } }} Timbre
 */

/** The kit's struck timbres. A soundscape may pass a {@link Timbre} of its own instead. */
export const TIMBRES = Object.freeze({
  /** @type {Timbre} */
  glass: { attack: 0.006, decay: 2.4, partials: [[1, 1, 1], [2, 0.12, 0.6], [3, 0.05, 0.4]], fm: { ratio: 2, index: 1.4, fall: 0.25 } },
  /** @type {Timbre} */
  felt: { attack: 0.012, decay: 1.7, partials: [[1, 1, 1], [2, 0.28, 0.55], [3, 0.09, 0.35], [4, 0.03, 0.25]] },
  /** @type {Timbre} */
  mallet: { attack: 0.006, decay: 1.0, partials: [[1, 1, 1], [3.98, 0.2, 0.18], [2, 0.06, 0.5]] },
  /** @type {Timbre} */
  kalimba: { attack: 0.007, decay: 1.3, partials: [[1, 1, 1], [5.95, 0.12, 0.1], [2.01, 0.07, 0.45]] },
  /** @type {Timbre} */
  bell: { attack: 0.009, decay: 3.2, partials: [[1, 1, 1], [2, 0.3, 0.7], [3, 0.12, 0.5], [4.2, 0.05, 0.3]] },
  // Activity timbres. Pluck: dry and short. Wood: a hollow block.
  /** @type {Timbre} */
  pluck: { attack: 0.005, decay: 0.38, partials: [[1, 1, 1], [2, 0.45, 0.35], [3, 0.22, 0.22], [4, 0.1, 0.15]] },
  /** @type {Timbre} */
  wood: { attack: 0.005, decay: 0.42, partials: [[1, 1, 1], [3.98, 0.34, 0.15], [2.01, 0.1, 0.4], [6.3, 0.06, 0.08]] },
  // Error timbres. Clang: partials at no whole-number ratio, so it never
  // fuses into one pitch. Grit: a stretched sawtooth series whose upper
  // partials beat against each other.
  /** @type {Timbre} */
  clang: { attack: 0.006, decay: 1.3, partials: [[1, 1, 1], [1.41, 0.55, 0.6], [2.31, 0.32, 0.4], [3.72, 0.16, 0.25]] },
  /** @type {Timbre} */
  grit: { attack: 0.008, decay: 1.2, partials: [[1, 1, 1], [2.03, 0.5, 0.7], [3.07, 0.34, 0.5], [4.13, 0.25, 0.4], [5.21, 0.2, 0.3], [6.3, 0.14, 0.25]] },
});

/** @typedef {keyof typeof TIMBRES} TimbreName */

/**
 * @typedef {object} StrikeOptions
 * @property {number} when - Start time.
 * @property {number} vel - Linear peak gain.
 * @property {number} [midi] - Pitch as a MIDI note (or give `hz`); folded into the band.
 * @property {number} [hz] - Pitch in Hz.
 * @property {TimbreName|Timbre} timbre - A kit timbre, or one of your own.
 * @property {number} [decayScale] - Longer or shorter ring.
 * @property {number} [wet] - Reverb send.
 * @property {number} [cut] - End the note early (a phrase that trails off).
 */

/**
 * One struck note: additive partials, upper ones dying sooner, optional soft FM.
 * @param {BaseAudioContext} ctx - The context.
 * @param {Dest} dest - Where it goes.
 * @param {StrikeOptions} o - The note.
 * @returns {number} When the note has rung out.
 */
export function strike(ctx, dest, o) {
  const tb = typeof o.timbre === 'string' ? TIMBRES[o.timbre] : o.timbre;
  const f0 = clampHz(o.hz ?? mtof(o.midi ?? 69));
  const attack = Math.max(MIN_ATTACK, tb.attack);
  const decay = tb.decay * (o.decayScale ?? 1);
  const when = o.when;
  const end = when + attack + (o.cut ?? decay) + 0.05;

  const env = ctx.createGain();
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(o.vel, when + attack);
  env.gain.setTargetAtTime(0, when + attack, (o.cut ?? decay) / 5);
  /** @type {AudioNode[]} */
  const nodes = [env];
  connectOut(ctx, env, dest, o.wet, nodes);

  /** @type {OscillatorNode|null} */
  let first = null;
  for (const [ratio, lvl, ds] of tb.partials) {
    const f = f0 * ratio;
    if (f > PARTIAL_CAP) continue;
    const osc = ctx.createOscillator();
    osc.frequency.value = f;
    const g = ctx.createGain();
    // Upper partials die sooner, so a note darkens as it rings.
    g.gain.setValueAtTime(lvl, when);
    if (ds < 1) g.gain.setTargetAtTime(0, when + attack, (decay * ds) / 4);
    osc.connect(g).connect(env);
    if (tb.fm && ratio === 1) {
      const mod = ctx.createOscillator();
      mod.frequency.value = f * tb.fm.ratio;
      const mg = ctx.createGain();
      mg.gain.setValueAtTime(f * tb.fm.index, when);
      mg.gain.setTargetAtTime(0, when + attack, tb.fm.fall / 3);
      mod.connect(mg).connect(osc.frequency);
      mod.start(when);
      mod.stop(end);
      nodes.push(mod, mg);
    }
    osc.start(when);
    osc.stop(end);
    nodes.push(osc, g);
    first ??= osc;
  }
  // Every oscillator stops at `end`, so the first one's end disposes the lot.
  if (first) disposeOnEnd(first, nodes);
  return end;
}

/**
 * @typedef {object} HeldTone
 * @property {(i: number, midi: number, at: number, time?: number) => void} glide - Glide note `i` to a new MIDI pitch.
 * @property {(level: number, at: number, time?: number) => void} level - Fade to `level` (linear) around `at`.
 * @property {(hz: number, at: number, time?: number) => void} filter - Move the lowpass around `at`.
 * @property {(at: number, time?: number) => void} release - Fade out from `at` and stop.
 * @property {() => void} stop - Stop at once and disconnect (the desk or room left).
 */

/**
 * @typedef {object} HoldOptions
 * @property {number} when - Start time.
 * @property {number[]} midis - Notes (may be empty for a noise wash).
 * @property {number} level - Linear level.
 * @property {number} [attack] - Seconds to full level.
 * @property {OscillatorType} [wave] - Oscillator shape.
 * @property {number} [lowpass] - Low-pass cutoff in Hz (default 900).
 * @property {number} [highpass] - A high-pass too, in Hz: with `lowpass`, a band.
 * @property {NoiseColour} [noise] - Add looping noise of this colour (a wash, a hum's air).
 * @property {number} [noiseLevel] - The noise's share against one note (default 1).
 * @property {string} [noiseSeed] - Seed of the noise, so two washes differ.
 * @property {number} [beat] - A second oscillator this many Hz above each note (audible beating).
 * @property {number} [detuneCents] - A pair either side of each note (a soft chorus).
 * @property {number} [wet] - Reverb send.
 * @property {{ rate: number, depth: number }} [breathe] - Slow amplitude swell.
 * @property {{ rate: number, depth: number }} [rough] - 20–40 Hz amplitude modulation, heard as harshness.
 * @property {'linear'|'exp'} [curve] - Attack shape.
 */

/**
 * A held tone: oscillators (and optionally noise) through a lowpass, with its
 * own envelope — dyads, drones, swells, a bed, a noise wash. Nothing may be
 * held for a whole state: release it, or let the pacer recur it instead.
 * @param {BaseAudioContext} ctx - The context.
 * @param {Dest} dest - Where it goes.
 * @param {HoldOptions} o - What to hold.
 * @returns {HeldTone} A handle to glide, fade and release it.
 */
export function hold(ctx, dest, o) {
  const attack = Math.max(0.02, o.attack ?? 1.5);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = o.noise ? clampNoiseHz(o.lowpass ?? 900) : o.lowpass ?? 900;
  lp.Q.value = 0.5;
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, o.when);
  if (o.curve === 'exp') env.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.level), o.when + attack);
  else env.gain.linearRampToValueAtTime(o.level, o.when + attack);
  // [hp →] lp → env → [breathe] → [rough] → out → dry (+ send → wet)
  const out = ctx.createGain();
  /** @type {AudioNode[]} */
  const nodes = [lp, env, out];
  /** @type {AudioNode} */
  let input = lp;
  if (o.highpass) {
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = o.highpass;
    hp.Q.value = 0.5;
    hp.connect(lp);
    nodes.push(hp);
    input = hp;
  }
  /** @type {AudioScheduledSourceNode[]} */
  const lfos = [];
  /** @type {AudioNode} */
  let tail = lp.connect(env);
  // Amplitude modulation after the envelope, so release stays clean.
  for (const mod of [o.breathe, o.rough]) {
    if (!mod) continue;
    const mg = ctx.createGain();
    mg.gain.value = 1 - mod.depth / 2;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = mod.rate;
    const lg = ctx.createGain();
    lg.gain.value = mod.depth / 2;
    lfo.connect(lg).connect(mg.gain);
    tail = tail.connect(mg);
    lfo.start(o.when);
    lfos.push(lfo);
    nodes.push(mg, lg, lfo);
  }
  tail.connect(out);
  connectOut(ctx, out, dest, o.wet, nodes);

  /** @type {{ osc: OscillatorNode, offset: number }[][]} one group per note */
  const voices = o.midis.map((m) => {
    const f = clampHz(mtof(m));
    /** @type {{ osc: OscillatorNode, offset: number }[]} */
    const group = [];
    /**
     * @param {number} hz
     * @param {number} lvl
     * @param {number} [cents]
     */
    const add = (hz, lvl, cents = 0) => {
      const osc = ctx.createOscillator();
      osc.type = o.wave ?? 'triangle';
      osc.frequency.value = hz;
      osc.detune.value = cents;
      const g = gain(ctx, lvl);
      osc.connect(g).connect(input);
      osc.start(o.when);
      nodes.push(osc, g);
      group.push({ osc, offset: hz - f });
    };
    const n = 1 + (o.beat ? 1 : 0) + (o.detuneCents ? 2 : 0);
    add(f, 1 / n);
    if (o.beat) add(f + o.beat, 1 / n);
    if (o.detuneCents) {
      add(f, 1 / n, o.detuneCents);
      add(f, 1 / n, -o.detuneCents);
    }
    return group;
  });
  /** @type {AudioScheduledSourceNode[]} */
  const sources = [...voices.flat().map((v) => v.osc)];
  if (o.noise) {
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx, o.noise, { seed: o.noiseSeed ?? 'kit' });
    src.loop = true;
    const g = gain(ctx, o.noiseLevel ?? 1);
    src.connect(g).connect(input);
    src.start(o.when);
    nodes.push(src, g);
    sources.push(src);
  }
  const oscs = [...sources, ...lfos];

  let ended = false;
  return {
    glide(i, midi, at, time = 0.4) {
      const f = clampHz(mtof(midi));
      for (const v of voices[i] ?? []) v.osc.frequency.setTargetAtTime(f + v.offset, at, time / 3);
    },
    level(lvl, at, time = 0.5) {
      holdParam(env.gain, at);
      env.gain.setTargetAtTime(lvl, at, time / 3);
    },
    filter(hz, at, time = 0.5) {
      holdParam(lp.frequency, at);
      lp.frequency.setTargetAtTime(o.noise ? clampNoiseHz(hz) : hz, at, time / 3);
    },
    release(at, time = 1.5) {
      if (ended) return;
      ended = true;
      holdParam(env.gain, at);
      env.gain.setTargetAtTime(0, at, time / 5);
      const stop = at + time * 1.2 + 0.05;
      for (const osc of oscs) osc.stop(stop);
      const last = oscs[0];
      if (last) disposeOnEnd(last, nodes);
    },
    stop() {
      if (ended) return;
      ended = true;
      for (const osc of oscs) osc.stop();
      for (const n of nodes) n.disconnect();
    },
  };
}

/**
 * @typedef {object} Lfo
 * @property {(hz: number, at: number, time?: number) => void} rate - Move its rate around `at`.
 * @property {(depth: number, at: number, time?: number) => void} depth - Move its depth around `at`.
 * @property {(at?: number) => void} stop - Stop at `at` (default now) and disconnect.
 */

/**
 * A slow oscillator added to a parameter: the parameter's own value is the
 * centre and it swings `depth` either side. A pulse in a gain (a gain node at
 * 1, depth 0.3: a chug), a filter that wanders (two at rates that never line
 * up read as random), a slow swell. Its rate and depth can follow the room.
 * @param {BaseAudioContext} ctx - The context.
 * @param {AudioParam} param - The parameter to move.
 * @param {{ when: number, rate: number, depth: number, wave?: OscillatorType }} o -
 *   Start time, rate in Hz, depth in the parameter's units, and shape (default sine).
 * @returns {Lfo} A handle.
 */
export function lfo(ctx, param, o) {
  const osc = ctx.createOscillator();
  osc.type = o.wave ?? 'sine';
  osc.frequency.value = o.rate;
  const g = gain(ctx, o.depth);
  osc.connect(g).connect(param);
  osc.start(o.when);
  let ended = false;
  return {
    rate(hz, at, time = 1) {
      holdParam(osc.frequency, at);
      osc.frequency.setTargetAtTime(hz, at, time / 3);
    },
    depth(d, at, time = 1) {
      holdParam(g.gain, at);
      g.gain.setTargetAtTime(d, at, time / 3);
    },
    stop(at) {
      if (ended) return;
      ended = true;
      if (at === undefined) {
        osc.stop();
        osc.disconnect();
        g.disconnect();
        return;
      }
      osc.stop(at);
      disposeOnEnd(osc, [osc, g]);
    },
  };
}

/** @type {WeakMap<BaseAudioContext, Map<string, AudioBuffer>>} */
const wanderCache = new WeakMap();
/** Random values in one wander's loop: at four a second, half an hour before it repeats. */
const WANDER_POINTS = 8192;

/**
 * A loop of seeded random values in [-1, 1], one per sample, made once per
 * context and seed. Played very slowly it is a random curve.
 * @param {BaseAudioContext} ctx
 * @param {string} seed
 * @returns {AudioBuffer} The values.
 */
function wanderPoints(ctx, seed) {
  let byCtx = wanderCache.get(ctx);
  if (!byCtx) {
    byCtx = new Map();
    wanderCache.set(ctx, byCtx);
  }
  const cached = byCtx.get(seed);
  if (cached) return cached;
  const r = rngFromSeed(`wander:${seed}`);
  const buf = ctx.createBuffer(1, WANDER_POINTS, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = r.next() * 2 - 1;
  byCtx.set(seed, buf);
  return buf;
}

/**
 * A slow random swing added to a parameter, where {@link lfo} is a regular
 * one: the parameter's own value is the centre and it wanders up to about
 * `depth` either side, through `rate` new random values a second joined
 * smoothly. Nothing repeats for a long while, so a surge of water, a gust,
 * a breath or a pulse that drifts never settles into a cycle the ear learns.
 * Seeded: the same seed wanders the same way at every sample rate, so an
 * offline render measures what plays live. A handle like {@link lfo}'s.
 * @param {BaseAudioContext} ctx - The context.
 * @param {AudioParam} param - The parameter to move.
 * @param {{ when: number, rate: number, depth: number, seed?: string }} o -
 *   Start time, new values a second, depth in the parameter's units, and seed
 *   (two wanders with one seed move together).
 * @returns {Lfo} A handle: `rate` moves how many values a second.
 */
export function wander(ctx, param, o) {
  const src = ctx.createBufferSource();
  src.buffer = wanderPoints(ctx, o.seed ?? 'kit');
  src.loop = true;
  // One value a sample, read `rate` values a second: the source interpolates between them.
  src.playbackRate.value = o.rate / ctx.sampleRate;
  const smooth = ctx.createBiquadFilter();
  smooth.type = 'lowpass';
  smooth.frequency.value = o.rate;
  smooth.Q.value = 0.5;
  const g = gain(ctx, o.depth);
  src.connect(smooth).connect(g).connect(param);
  src.start(o.when);
  let ended = false;
  return {
    rate(hz, at, time = 1) {
      holdParam(src.playbackRate, at);
      src.playbackRate.setTargetAtTime(hz / ctx.sampleRate, at, time / 3);
      holdParam(smooth.frequency, at);
      smooth.frequency.setTargetAtTime(hz, at, time / 3);
    },
    depth(d, at, time = 1) {
      holdParam(g.gain, at);
      g.gain.setTargetAtTime(d, at, time / 3);
    },
    stop(at) {
      if (ended) return;
      ended = true;
      if (at === undefined) {
        src.stop();
        for (const n of [src, smooth, g]) n.disconnect();
        return;
      }
      src.stop(at);
      disposeOnEnd(src, [src, smooth, g]);
    },
  };
}

/**
 * A generated impulse response: decaying stereo noise, darker as it decays.
 * A room is made once per ensemble and shared by every desk's {@link routeInto}.
 * @param {BaseAudioContext} ctx - The context.
 * @param {{ size: number, decay?: number, damping?: number, rng?: import('./soundscape.js').SoundRng, seed?: string }} o -
 *   `size`: length in seconds. `decay`: the tail's time constant (default a
 *   quarter of the size). `damping`: 0..1, how much darker the tail grows
 *   (default 0.55). Seeded by `rng` (from `host.rng`) or `seed`.
 * @returns {AudioBuffer} The impulse response.
 */
export function makeRoom(ctx, { size, decay = size / 4, damping = 0.55, rng, seed = 'room' }) {
  const r = rng ?? rngFromSeed(seed);
  const len = Math.floor(ctx.sampleRate * size);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / ctx.sampleRate;
      const pre = t < 0.03 ? t / 0.03 : 1;
      const n = (r.next() * 2 - 1) * Math.exp(-t / decay) * pre;
      // Darker with time: the one-pole coefficient closes as the tail decays.
      const a = 0.35 + damping * Math.min(1, t / size);
      lp = lp * a + n * (1 - a);
      d[i] = lp * 0.5;
    }
  }
  return buf;
}

/**
 * Where voices go into one bus: a dry input and a reverb send, both landing
 * in that bus, so the tail follows whatever the room does to it (ducking,
 * crowd scaling, mute). It is itself a {@link Dest}.
 * @typedef {object} Route
 * @property {AudioNode} dry - The dry input.
 * @property {AudioNode|null} wet - The reverb send (null without a room).
 * @property {AudioNode[]} nodes - Everything it made.
 * @property {() => void} dispose - Disconnect it.
 */

/**
 * Route voices into a bus, dry plus a send through `room`.
 * @param {AudioNode} bus - The bus (a desk's, or the bed).
 * @param {AudioBuffer|null} room - An impulse response from {@link makeRoom}, or null for dry only.
 * @param {{ wet?: number }} [options] - The send's own level (default 1; each voice sets its own send too).
 * @returns {Route} The route.
 */
export function routeInto(bus, room, { wet = 1 } = {}) {
  const ctx = bus.context;
  const dry = gain(ctx);
  dry.connect(bus);
  /** @type {AudioNode[]} */
  const nodes = [dry];
  /** @type {AudioNode|null} */
  let send = null;
  if (room) {
    send = gain(ctx, wet);
    const conv = ctx.createConvolver();
    conv.buffer = room;
    send.connect(conv).connect(bus);
    nodes.push(send, conv);
  }
  return {
    dry, wet: send, nodes,
    dispose() {
      for (const n of nodes) n.disconnect();
    },
  };
}

// ============================================================================
// Recordings
// ============================================================================

/**
 * A voice that may outlast its call: a loop, a held tone.
 * @typedef {object} Voice
 * @property {number} end - When it has rung out (Infinity while it loops).
 * @property {(at: number, time?: number) => void} release - Fade out from `at` and stop.
 * @property {() => void} stop - Stop at once.
 * @property {(rate: number, at: number, time?: number) => void} rate - Move its
 *   speed (and so its pitch) around `at`, as a multiple of the speed it
 *   started at: an engine's revs following the room. A voice that cannot change speed ignores it.
 * @property {(gain: number, at: number, time?: number) => void} level - Move
 *   its gain around `at` (a loop's; a one-shot's fade-out is cancelled by it).
 */

/**
 * @typedef {object} PlayOptions
 * @property {number} when - Start time.
 * @property {number} [gain] - Linear gain (default 1).
 * @property {number} [rate] - Playback rate (default 1; 2 is an octave up).
 * @property {number} [offset] - Seconds into the recording to start.
 * @property {number} [duration] - Seconds to play (default: to its end, once).
 * @property {boolean} [loop] - Loop until released.
 * @property {number} [loopStart] - Loop from here (seconds), inside the audio.
 * @property {number} [loopEnd] - Loop to here (seconds).
 * @property {number} [attack] - Fade in over this (at least {@link MIN_ATTACK}).
 * @property {number} [release] - Fade out over this at the end (default 0.02).
 * @property {number} [wet] - Reverb send.
 */

/**
 * Play a recording (from `host.samples.get(slot)`).
 * @param {AudioBuffer} buffer - The recording.
 * @param {Dest} dest - Where it goes.
 * @param {PlayOptions} o - How.
 * @returns {Voice} A handle.
 */
export function play(buffer, dest, o) {
  const ctx = asDest(dest).dry.context;
  const rate = o.rate ?? 1;
  const when = o.when;
  const offset = o.offset ?? 0;
  const attack = Math.max(MIN_ATTACK, o.attack ?? MIN_ATTACK);
  const fall = o.release ?? 0.02;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = rate;
  if (o.loop) {
    src.loop = true;
    if (o.loopStart !== undefined) src.loopStart = o.loopStart;
    if (o.loopEnd !== undefined) src.loopEnd = o.loopEnd;
  }
  const env = ctx.createGain();
  const g = o.gain ?? 1;
  env.gain.setValueAtTime(0, when);
  env.gain.linearRampToValueAtTime(g, when + attack);
  /** @type {AudioNode[]} */
  const nodes = [src, env];
  src.connect(env);
  connectOut(ctx, env, dest, o.wet, nodes);
  const length = o.duration ?? (o.loop ? Infinity : (buffer.duration - offset) / rate);
  const end = when + length;
  if (Number.isFinite(end)) {
    env.gain.setValueAtTime(g, Math.max(when + attack, end - fall));
    env.gain.linearRampToValueAtTime(0, end);
    src.start(when, offset);
    src.stop(end + 0.01);
  } else {
    src.start(when, offset);
  }
  disposeOnEnd(src, nodes);
  let ended = Number.isFinite(end);
  return {
    end,
    release(at, time = 0.5) {
      if (ended) return;
      ended = true;
      holdParam(env.gain, at);
      env.gain.setTargetAtTime(0, at, time / 5);
      src.stop(at + time * 1.2 + 0.05);
    },
    stop() {
      try {
        src.stop();
      } catch {
        // Never started or already stopped: nothing to stop.
      }
      for (const n of nodes) n.disconnect();
    },
    rate(r, at, time = 0.5) {
      holdParam(src.playbackRate, at);
      src.playbackRate.setTargetAtTime(r * rate, at, time / 3);
    },
    level(v, at, time = 0.5) {
      holdParam(env.gain, at);
      env.gain.setTargetAtTime(v, at, time / 3);
    },
  };
}

/**
 * The same sound from a recording when the soundscape has one, else from
 * synthesis: write the stand-in once, and a file added later changes no code.
 * `options` are {@link PlayOptions} plus whatever your synth reads; the synth
 * may return when it has rung out (a number) or a {@link Voice}.
 * @param {{ samples: import('./soundscape.js').SampleBank }} host - The soundscape's host.
 * @param {string} slot - The slot in `SAMPLES`.
 * @param {(dest: Dest, options: PlayOptions & Record<string, unknown>) => number|Voice} synth - The stand-in.
 * @returns {(dest: Dest, options: PlayOptions & Record<string, unknown>) => Voice} The sound.
 */
export function sampleOr(host, slot, synth) {
  return (dest, options) => {
    const buffer = host.samples.get(slot);
    if (buffer) return play(buffer, dest, options);
    const made = synth(dest, options);
    if (typeof made !== 'number') return made;
    return { end: made, release() {}, stop() {}, rate() {}, level() {} };
  };
}

// ============================================================================
// Manners
// ============================================================================

/** States in which the agent loop runs: every one but `waiting` and `idle`. */
export const RUNNING_STATES = Object.freeze([
  'retrying', 'stalled', 'long', 'run', 'edit', 'web', 'search', 'read', 'other',
  'compacting', 'thinking', 'writing', 'preparing',
]);

/**
 * @param {string} state - A desk state (`juggler/soundscape`'s `SOUND_STATES`).
 * @returns {boolean} Whether the agent loop runs in it: every state but
 *   `waiting` and `idle`, including any a later version adds.
 */
export const isRunning = (state) => state !== 'waiting' && state !== 'idle';

/** The most seconds a running desk may go without a sound. */
export const LIVENESS_GAP = 8;
/** The same for a stalled desk. */
export const STALLED_GAP = 15;

/** How many times a call repeats before the wait goes silent. */
export const RECALLS = 2;
/** Seconds between a call's repeats. */
export const RECALL_EVERY = 45;

/**
 * @typedef {object} Recaller
 * @property {(when: number, detail?: string) => void} call - The call: plays
 *   it now (`n` = 0) and schedules its recalls.
 * @property {(until: number) => void} tick - Play the recalls due before `until` (from `advance`).
 * @property {() => void} cancel - Answered, or the wait is over: no more recalls.
 * @property {boolean} pending - Whether a recall is still to come.
 */

/**
 * The call's manners: played on the `call` signal, repeated {@link RECALLS}
 * times every {@link RECALL_EVERY} seconds, then silence until answered.
 * `play(when, n, detail)` makes the sound: `n` is 0 for the call itself, then
 * 1, 2… for each recall, which should be quieter (`LEVELS.quiet`, softer
 * again each time if you like).
 * @param {{ play: (when: number, n: number, detail: string|undefined) => void, every?: number, times?: number }} options -
 *   The sound, and the spacing and count (tests only; keep the defaults).
 * @returns {Recaller} The recaller.
 */
export function createRecaller({ play: sound, every = RECALL_EVERY, times = RECALLS }) {
  let at = Infinity;
  let left = 0;
  /** @type {string|undefined} */
  let detail;
  return {
    call(when, d) {
      detail = d;
      sound(when, 0, d);
      at = when + every;
      left = times;
    },
    tick(until) {
      while (left > 0 && at <= until) {
        sound(at, times - left + 1, detail);
        left--;
        at += every;
      }
    },
    cancel() {
      at = Infinity;
      left = 0;
    },
    get pending() {
      return left > 0;
    },
  };
}

/**
 * @typedef {object} Pacer
 * @property {(state: string, when: number) => void} set - The desk's state
 *   changed: keeps the schedule running (a step already due stays due), starts
 *   it at `when` if nothing was due, and stops it while the desk waits or idles.
 * @property {(when: number) => void} resume - Due the next step at `when` (a
 *   new section starting, or `restore`). Ignored while not running.
 * @property {(until: number) => void} tick - Run every step due before `until` (from `advance`).
 * @property {() => void} stop - Nothing more until `set` or `resume`.
 * @property {string} state - The state it paces.
 * @property {number} next - When the next step is due (Infinity when none).
 */

/**
 * Intermittent sound that keeps the liveness rule. `step(t, state)` plays one
 * mark at `t` and returns when the next is due; the pacer calls it no later
 * than {@link LIVENESS_GAP} seconds after the last ({@link STALLED_GAP} while
 * stalled), however long the step asked for, and never while the desk waits
 * on the user or idles. So a step must make a sound every time it is called
 * in a running state. A step's own rhythm (busier when busy, sparser in a
 * crowd) is kept whenever it is inside those bounds.
 * @param {{ step: (t: number, state: string) => number, gap?: number, stalledGap?: number }} options -
 *   The step; the bounds (keep the defaults unless your marks are longer than a second).
 * @returns {Pacer} The pacer.
 */
export function createPacer({ step, gap = LIVENESS_GAP, stalledGap = STALLED_GAP }) {
  let state = 'idle';
  let next = Infinity;
  return {
    get state() {
      return state;
    },
    get next() {
      return next;
    },
    set(s, when) {
      state = s;
      if (!isRunning(s)) next = Infinity;
      else if (next === Infinity) next = when + 0.1;
    },
    resume(when) {
      if (isRunning(state)) next = when;
    },
    tick(until) {
      while (next < until) {
        const t = next;
        const due = step(t, state);
        if (!isRunning(state)) {
          next = Infinity;
          break;
        }
        const most = t + (state === 'stalled' ? stalledGap : gap);
        next = Math.min(Math.max(Number.isFinite(due) ? due : most, t + 0.02), most);
      }
    },
    stop() {
      next = Infinity;
    },
  };
}

// ============================================================================
// Checking
// ============================================================================

/** Sample rate the check renders at. */
const CHECK_RATE = 11025;
/** Seconds a figure started by an event may reach past it. */
const FIGURE = 3;
/** Seconds a figure begun in `advance` before `until` may reach past it (a sweep, a pair of notes). */
const SPREAD = 1;
/** Window, in seconds, over which "is anything sounding" is judged. */
const WINDOW = 0.1;
/** A window peaking below this (dBFS) is silent. */
const SILENT = -50;
/** Below this (dBFS), nothing at all is heard. */
const QUIET = -60;
/** Seconds each running state is rendered; a stall longer. */
const SEGMENT = 14;
const STALLED_SEGMENT = 30;
/** Seconds between the gestures of one render, and between its signals. */
const GESTURE_GAP = 4;
const SIGNAL_GAP = 5;
/** What the liveness measure forgives: a mark's onset inside one window. */
const SLACK = 0.5;
/** Running states per liveness render. */
const LIVENESS_CHUNK = 3;
/** The buses a desk and the room play into, in the order the check's renders carry them as channels. */
export const BUSES = Object.freeze(/** @type {const} */ (['texture', 'gesture', 'signal', 'bed']));

/**
 * @param {number} x - A measurement.
 * @returns {string} `x` to one decimal place.
 */
const n1 = (x) => formatNumber(x, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/**
 * What {@link checkSoundscape} found.
 * @typedef {object} SoundscapeCheck
 * @property {string[]} failures - Every rule broken, each in plain words
 *   ("Silent for 11.2 s while edit, 3.0 s in (the limit is 8 s)"). Empty when
 *   the soundscape keeps every rule.
 * @property {number} passed - Rules kept.
 * @property {number} failed - Rules broken (one rule may list several failures).
 * @property {Record<typeof BUSES[number], number>} peaks - The loudest each
 *   bus got across every render, in dBFS, beside {@link PEAK_LIMITS}.
 */

/**
 * @typedef {object} CheckOptions
 * @property {(seed: string) => import('./soundscape.js').SoundRng} [rng] - The
 *   host's seeded streams (the kit's {@link rngFromSeed} by default).
 * @property {(done: number, total: number) => void} [onProgress] - Called as each rule finishes.
 */

/**
 * @typedef {object} CheckStage
 * @property {import('./soundscape.js').SoundPerformer} perf - The desk.
 * @property {(seed: string) => import('./soundscape.js').SoundPerformer} desk - Another desk on the same buses.
 * @property {(when: number, fn: () => void) => void} at - Run an event call at `when`.
 * @property {() => Promise<Float32Array[]>} render - Render; the four bus channels.
 * @property {string[]} faults - Every rule broken while it ran, in plain words.
 */

/**
 * A soundscape on a stand-in host: one desk, its buses on channels 0–2 and
 * the bed on 3. While the soundscape runs, `AudioNode.prototype.connect` and
 * `AudioScheduledSourceNode.prototype.start` are watched (synchronously,
 * around each call, never across an await) and the context's `currentTime`
 * counts its reads.
 * @param {typeof import('./soundscape.js').default} Klass - The soundscape.
 * @param {number} seconds - Render length.
 * @param {(seed: string) => import('./soundscape.js').SoundRng} rng - Seeded streams.
 * @param {{ crowd?: number, hearBed?: boolean }} [options] - How many desks the ensemble is told are
 *   working (none by default, so a bed that follows the room stays off), and whether the bed bus
 *   reaches the render (unheard, the engine never renders the bed at all).
 * @returns {Promise<CheckStage>} The stage.
 */
async function checkStage(Klass, seconds, rng, { crowd = 0, hearBed = false } = {}) {
  const ctx = new globalThis.OfflineAudioContext(4, Math.ceil(CHECK_RATE * seconds), CHECK_RATE);
  const merger = ctx.createChannelMerger(4);
  merger.connect(ctx.destination);
  const [texture, gesture, signal, bed] = /** @type {[GainNode, GainNode, GainNode, GainNode]} */ (BUSES.map((_, i) => {
    const g = ctx.createGain();
    if (i < 3 || hearBed) g.connect(merger, 0, i);
    return g;
  }));
  const samples = await loadSamples(Klass, ctx, { log: () => {} });
  /** @type {string[]} */
  const faults = [];
  const note = (/** @type {string} */ f) => { if (faults.length < 8 && !faults.includes(f)) faults.push(f); };
  const timeDesc = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis.BaseAudioContext.prototype, 'currentTime'));
  let watching = false;
  Object.defineProperty(ctx, 'currentTime', {
    get() {
      if (watching) note(t('Read currentTime, which a soundscape never may: it plays only at the times it is given'));
      return timeDesc.get?.call(ctx);
    },
  });

  /**
   * Run `fn` watching what it connects and starts.
   * @template T
   * @param {string} what - The call, for a fault.
   * @param {number} horizon - The latest any source may start.
   * @param {() => T} fn - The call.
   * @returns {T} Its result.
   */
  const watch = (what, horizon, fn) => {
    const connect = globalThis.AudioNode.prototype.connect;
    const start = globalThis.AudioScheduledSourceNode.prototype.start;
    globalThis.AudioNode.prototype.connect = /** @type {AudioNode['connect']} */ (/** @type {unknown} */ (
      /**
       * @this {AudioNode}
       * @param {AudioNode|AudioParam} dest - Where it connects.
       * @param {...number} rest - Output and input.
       * @returns {unknown} What `connect` returns.
       */
      function patched(dest, ...rest) {
        if (dest === ctx.destination) note(t('{call} connected straight to the output instead of to a bus it was given', { call: what }));
        return Reflect.apply(connect, this, [dest, ...rest]);
      }));
    /**
     * @this {AudioScheduledSourceNode}
     * @param {number} [when] - Its start.
     * @param {...number} rest - Offset and duration.
     */
    globalThis.AudioScheduledSourceNode.prototype.start = function patched(when = 0, ...rest) {
      if (when > horizon + 1e-6) {
        note(t('{call} started a sound at {when} s, past {horizon} s', { call: what, when: n1(when), horizon: n1(horizon) }));
      }
      Reflect.apply(start, this, [when, ...rest]);
    };
    watching = true;
    try {
      return fn();
    } finally {
      watching = false;
      globalThis.AudioNode.prototype.connect = connect;
      globalThis.AudioScheduledSourceNode.prototype.start = start;
    }
  };

  const ensemble = watch('createEnsemble', 0, () => new Klass().createEnsemble({ ctx, bed, rng, log: () => {}, samples }));
  const perf = watch('createPerformer', 0, () => ensemble.createPerformer('conformance-desk', { buses: { texture, gesture, signal }, depth: 0 }));
  watch('roomChanged', FIGURE, () => ensemble.roomChanged({ working: crowd, waiting: 0 }, 0));
  watch('setLevels', FIGURE, () => perf.setLevels(0, 0, 0));
  let reached = 0;
  /** @param {number} until */
  const advance = (until) => {
    // The room advances every 0.1–1.2 s; 0.5 s stands for it.
    while (reached < until) {
      reached = Math.min(until, reached + 0.5);
      const to = reached;
      watch('advance', to + SPREAD, () => ensemble.advance(to));
    }
  };
  return {
    perf, faults,
    desk(seed) {
      const p = watch('createPerformer', 0, () => ensemble.createPerformer(seed, { buses: { texture, gesture, signal }, depth: 0 }));
      watch('setLevels', FIGURE, () => p.setLevels(0, 0, 0));
      return p;
    },
    at(when, fn) {
      advance(when);
      watch('an event', when + FIGURE, fn);
    },
    async render() {
      advance(seconds);
      const buf = await ctx.startRendering();
      return BUSES.map((_, i) => buf.getChannelData(i));
    },
  };
}

/**
 * Peak of channels between two times, in dBFS.
 * @param {Float32Array[]} chans - Channels at the check's rate.
 * @param {number} from - Start, in seconds.
 * @param {number} to - End, in seconds.
 * @returns {number} The peak.
 */
function peakDb(chans, from, to) {
  let p = 0;
  for (const d of chans) {
    for (let i = Math.max(0, Math.floor(from * CHECK_RATE)); i < Math.min(d.length, Math.floor(to * CHECK_RATE)); i++) p = Math.max(p, Math.abs(d[i] ?? 0));
  }
  return 20 * Math.log10(p + 1e-20);
}

/**
 * The longest silence on the desk's buses between two times.
 * @param {Float32Array[]} chans - The four channels.
 * @param {number} from - Start, in seconds.
 * @param {number} to - End, in seconds.
 * @returns {{ seconds: number, at: number }} Its length and where it began.
 */
function longestSilence(chans, from, to) {
  const desk = chans.slice(0, 3);
  let best = { seconds: 0, at: from };
  let since = from;
  for (let at = from; at < to; at += WINDOW) {
    if (peakDb(desk, at, at + WINDOW) >= SILENT) since = at + WINDOW;
    else if (at + WINDOW - since > best.seconds) best = { seconds: at + WINDOW - since, at: since };
  }
  return best;
}

/**
 * @param {readonly string[]|undefined} patterns - `MANIFEST.gestures`, or undefined for every one.
 * @returns {string[]} Every gesture kind they declare.
 */
function declaredGestures(patterns) {
  /** @type {string[]} */
  const kinds = [];
  for (const edge of ['start', 'end']) {
    for (const cat of SOUND_TOOL_CATEGORIES) {
      const kind = `${edge}:${cat}`;
      if (!patterns || patterns.some((p) => p === kind || p === `${edge}:*`)) kinds.push(kind);
    }
  }
  return kinds;
}

/**
 * Whether something started at `when`: it is heard, and stands 6 dB above
 * whatever was ringing just before (another figure's tail cannot pass for it).
 * @param {number} when - The onset time.
 * @param {Float32Array[]} desk - The desk's channels.
 * @returns {boolean} Whether there is an onset.
 */
function startsAt(when, desk) {
  const peak = peakDb(desk, when, when + 1);
  return peak > QUIET && peak >= peakDb(desk, when - 0.5, when) + 6;
}

/**
 * Check a soundscape against every rule the host holds soundscapes to, by
 * rendering it offline on a stand-in host whose four buses land on four
 * channels, so every sound is measured on the bus it was played into. A
 * soundscape that breaks these is wrong in ways nobody notices until it is
 * heard: a desk that goes quiet while its agent works, a call that never
 * stops, a restore that replays an entry, a voice too loud. Checked:
 * - it connects only to the buses it is given, never `destination`;
 * - it never reads `currentTime`;
 * - from `advance(until)` nothing starts more than a second after `until`,
 *   and from a state, gesture or signal at `when` nothing starts more than
 *   three seconds after it;
 * - every gesture its manifest declares, and every signal, makes a sound that
 *   starts when it does (`answered` against a wait left unanswered);
 * - `waiting` and `idle` go silent, and a `waiting` signal makes no call;
 * - `restore` is silent on the gesture and signal buses, and a restored
 *   wait or idle desk is silent altogether;
 * - each bus peaks within {@link PEAK_LIMITS}, and every sample is finite;
 * - the liveness rule: in every running state, at busyness 0 in a crowd of
 *   eight (where every bed is fullest), no silence longer than
 *   {@link LIVENESS_GAP} ({@link STALLED_GAP} while stalled);
 * - a call recalls {@link RECALLS} times, {@link RECALL_EVERY} seconds apart,
 *   then is silent.
 *
 * Its renders run side by side and take a few seconds in all. It needs a page
 * with Web Audio (`OfflineAudioContext`).
 * @param {typeof import('./soundscape.js').default} Klass - The soundscape class.
 * @param {CheckOptions} [options] - The host's streams, and progress.
 * @returns {Promise<SoundscapeCheck>} What it found.
 */
export async function checkSoundscape(Klass, { rng = rngFromSeed, onProgress } = {}) {
  let passed = 0;
  let failed = 0;
  let total = 0;
  /** @type {string[]} */
  const failures = [];
  /** @param {string[]} broken - What one rule found broken. */
  const tally = (broken) => {
    if (broken.length === 0) passed++;
    else {
      failed++;
      failures.push(...broken);
    }
    onProgress?.(passed + failed, total);
  };
  /** @type {Promise<void>[]} */
  const pending = [];
  /**
   * Start a rule. Rules run side by side: each builds its stage in
   * synchronous steps, and their renders overlap on the engine's own threads.
   * @param {() => string} label - The rule, in words, for a throw.
   * @param {() => Promise<string[]>} fn - Checks it; resolves to what it found broken.
   */
  function rule(label, fn) {
    total++;
    pending.push((async () => {
      try {
        tally(await fn());
      } catch (err) {
        tally([t('Threw while checking that {rule}: {error}', { rule: label(), error: extractErrorMessage(err) })]);
      }
    })());
  }

  /** @type {Record<string, number>} */
  const loudest = Object.fromEntries(BUSES.map((b) => [b, -Infinity]));
  /**
   * Render a stage, noting the rules every render must keep.
   * @param {CheckStage} st - The stage.
   * @param {string[]} broken - Where to note what it broke.
   * @returns {Promise<Float32Array[]>} The channels.
   */
  const rendered = async (st, broken) => {
    const chans = await st.render();
    broken.push(...st.faults);
    if (!chans.every((d) => d.every((x) => Number.isFinite(x)))) broken.push(t('Rendered a sample that is not a number'));
    BUSES.forEach((b, i) => { loudest[b] = Math.max(loudest[b] ?? -Infinity, peakDb([chans[i] ?? new Float32Array()], 0, Infinity)); });
    return chans;
  };

  /**
   * The liveness rule for some running states, each in turn in one render.
   * The room is told eight desks work, so its bed runs at its fullest; the
   * first of these renders hears it, and is where the bed is measured.
   * @param {readonly string[]} states - The states.
   * @param {boolean} hearBed - Whether this render hears the bed.
   * @returns {Promise<string[]>} What it broke.
   */
  async function liveness(states, hearBed) {
    /** @type {[string, number, number][]} state, from, to */
    const spans = [];
    let at = 1;
    for (const state of states) {
      const len = state === 'stalled' ? STALLED_SEGMENT : SEGMENT;
      spans.push([state, at, at + len]);
      at += len;
    }
    const st = await checkStage(Klass, at, rng, { crowd: 8, hearBed });
    let prev = 'idle';
    for (const [state, from] of spans) {
      const p = prev;
      st.at(from, () => st.perf.setState(state, from, { prev: p }));
      prev = state;
    }
    /** @type {string[]} */
    const broken = [];
    const chans = await rendered(st, broken);
    for (const [state, from, to] of spans) {
      const gap = state === 'stalled' ? STALLED_GAP : LIVENESS_GAP;
      const silence = longestSilence(chans, from, to);
      if (silence.seconds > gap + SLACK) {
        broken.push(t('Silent for {seconds} s while {state}, {offset} s in (the limit is {limit} s)', {
          seconds: n1(silence.seconds), state, offset: n1(silence.at - from), limit: gap,
        }));
      }
    }
    return broken;
  }

  for (let c = 0; c < RUNNING_STATES.length; c += LIVENESS_CHUNK) {
    const states = RUNNING_STATES.slice(c, c + LIVENESS_CHUNK);
    rule(() => t('{states} keep sounding', { states: formatList(states) }), () => liveness(states, c === 0));
  }

  rule(() => t('waiting and idle go silent'), async () => {
    const st = await checkStage(Klass, 40, rng);
    st.at(1, () => st.perf.setState('writing', 1, { prev: 'idle' }));
    st.at(6, () => st.perf.setState('waiting', 6, { prev: 'writing', detail: 'question' }));
    st.at(6, () => st.perf.signal('waiting', 6, 'question'));
    st.at(20, () => st.perf.setState('writing', 20, { prev: 'waiting' }));
    st.at(26, () => st.perf.setState('idle', 26, { prev: 'writing' }));
    /** @type {string[]} */
    const broken = [];
    const desk = (await rendered(st, broken)).slice(0, 3);
    const waiting = peakDb(desk, 12, 20);
    const idle = peakDb(desk, 32, 40);
    if (waiting >= QUIET) broken.push(t('Still sounding 6 s into waiting, at {db} dBFS', { db: n1(waiting) }));
    if (idle >= QUIET) broken.push(t('Still sounding 6 s into idle, at {db} dBFS', { db: n1(idle) }));
    return broken;
  });

  rule(() => t('every gesture the manifest declares sounds'), async () => {
    /** @type {[string, boolean, number][]} kind, ok, when */
    const plays = [];
    let at = 1;
    for (const kind of declaredGestures(Klass.MANIFEST.gestures)) {
      for (const ok of kind.startsWith('end:') ? [true, false] : [true]) {
        plays.push([kind, ok, at]);
        at += GESTURE_GAP;
      }
    }
    const st = await checkStage(Klass, at + 1, rng);
    for (const [kind, ok, when] of plays) st.at(when, () => st.perf.gesture(kind, when, { ok, long: false }));
    /** @type {string[]} */
    const broken = [];
    const desk = (await rendered(st, broken)).slice(0, 3);
    const silent = plays.filter(([, , when]) => !startsAt(when, desk))
      .map(([kind, ok, when]) => `${kind}${kind.startsWith('end:') ? (ok ? ' ok' : ' failed') : ''} (${n1(peakDb(desk, when, when + 1))} dBFS)`);
    if (silent.length > 0) broken.push(t('No sound from the gestures {gestures}', { gestures: formatList(silent) }));
    return broken;
  });

  rule(() => t('every signal sounds'), async () => {
    /** @type {[string, string|{strain: number}|undefined][]} */
    const signals = [
      ['call', 'question'], ['call', 'approval'], ['stalled', undefined], ['frustrated', { strain: 3 }],
      ['done', undefined], ['failed', undefined], ['cancelled', undefined],
    ];
    /** @type {string[]} */
    const broken = [];
    const left = SOUND_SIGNALS.filter((s) => s !== 'waiting' && s !== 'answered' && !signals.some(([k]) => k === s));
    if (left.length > 0) broken.push(t('Signals this check does not measure: {signals}', { signals: formatList(left) }));
    // Each on a desk of its own, so none changes what the next one plays.
    const st = await checkStage(Klass, 1 + signals.length * SIGNAL_GAP + 1, rng);
    const plays = signals.map(([kind, detail], i) => {
      const when = 1 + i * SIGNAL_GAP;
      const perf = st.desk(`signal-${i}`);
      st.at(when, () => perf.signal(kind, when, detail));
      return { label: typeof detail === 'string' ? `${kind} (${detail})` : kind, when };
    });
    const desk = (await rendered(st, broken)).slice(0, 3);
    const silent = plays.filter(({ when }) => !startsAt(when, desk)).map(({ label, when }) => `${label} (${n1(peakDb(desk, when, when + 1))} dBFS)`);
    if (silent.length > 0) broken.push(t('No sound from the signals {signals}', { signals: formatList(silent) }));
    return broken;
  });

  rule(() => t('answered sounds'), async () => {
    /** @type {string[]} */
    const broken = [];
    /**
     * @param {boolean} answer - Whether the wait is answered.
     * @returns {Promise<Float32Array[]>} A wait called at 1 s, answered at 4 s or not.
     */
    const take = async (answer) => {
      const st = await checkStage(Klass, 7, rng);
      st.at(1, () => st.perf.setState('waiting', 1, { prev: 'idle', detail: 'question' }));
      st.at(1, () => st.perf.signal('call', 1, 'question'));
      if (answer) st.at(4, () => st.perf.signal('answered', 4));
      return rendered(st, broken);
    };
    const [yes, no] = [await take(true), await take(false)];
    const diff = yes.slice(0, 3).map((d, ch) => d.map((x, i) => x - (no[ch]?.[i] ?? 0)));
    const peak = peakDb(diff, 4, 7);
    if (peak <= QUIET) broken.push(t('Answering a call changed nothing ({db} dBFS)', { db: n1(peak) }));
    return broken;
  });

  rule(() => t('restore plays no entry, and a restored wait or idle desk is silent'), async () => {
    /** @type {string[]} */
    const broken = [];
    // Every state on a desk of its own, all restored at once: none may sound
    // on the gesture or signal bus. Waiting and idle get a stage of their
    // own, where nothing may sound at all.
    const busy = SOUND_STATES.filter((s) => s !== 'waiting' && s !== 'idle');
    const st = await checkStage(Klass, 7, rng);
    for (const state of busy) {
      const perf = st.desk(`restore-${state}`);
      st.at(1, () => perf.restore({ state, busyness: 0.5, strain: 0 }, 1));
    }
    const cues = peakDb((await rendered(st, broken)).slice(1, 3), 1, 7);
    if (cues >= QUIET) broken.push(t('Restoring a running desk sounded on the gesture or signal bus, at {db} dBFS', { db: n1(cues) }));
    const still = await checkStage(Klass, 30, rng);
    const waitDesk = still.desk('restore-waiting');
    const idleDesk = still.desk('restore-idle');
    still.at(1, () => waitDesk.restore({ state: 'waiting', detail: 'approval', busyness: 0.5, strain: 0 }, 1));
    still.at(1, () => idleDesk.restore({ state: 'idle', busyness: 0, strain: 0 }, 1));
    const all = peakDb((await rendered(still, broken)).slice(0, 3), 1, 30);
    if (all >= QUIET) broken.push(t('A restored waiting or idle desk sounded, at {db} dBFS', { db: n1(all) }));
    return broken;
  });

  rule(() => t('a call recalls {count} times, then is silent', { count: RECALLS }), async () => {
    /** @type {string[]} */
    const broken = [];
    const last = 1 + RECALLS * RECALL_EVERY;
    const seconds = last + 16;
    const st = await checkStage(Klass, seconds, rng);
    st.at(1, () => st.perf.setState('waiting', 1, { prev: 'writing', detail: 'approval' }));
    st.at(1, () => st.perf.signal('call', 1, 'approval'));
    const desk = (await rendered(st, broken)).slice(0, 3);
    for (let n = 1; n <= RECALLS; n++) {
      const at = 1 + n * RECALL_EVERY;
      const peak = peakDb(desk, at - 0.1, at + 3);
      if (peak <= QUIET) broken.push(t('Recall {n} at {at} s made no sound ({db} dBFS)', { n, at, db: n1(peak) }));
    }
    const after = peakDb(desk, last + 12, seconds);
    if (after >= QUIET) broken.push(t('Still sounding 12 s after the last recall, at {db} dBFS', { db: n1(after) }));
    return broken;
  });

  // The levels are read from every render above, so this rule waits for them.
  total++;
  await Promise.all(pending);
  tally(BUSES.filter((b) => (loudest[b] ?? 0) > PEAK_LIMITS[b]).map((b) => t(
    'The {bus} bus peaked at {db} dBFS, over its limit of {limit} dBFS',
    { bus: b, db: n1(loudest[b] ?? 0), limit: PEAK_LIMITS[b] },
  )));

  return { failures, passed, failed, peaks: /** @type {SoundscapeCheck['peaks']} */ (loudest) };
}
