//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import {
  dbToGain, routeInto, gain, LEVELS, MAX_HZ, createPacer, createRecaller, deskRegister, relation, scaleNotes, SCALES,
} from 'juggler/soundscape-kit';
import * as v from './voices.js';

/**
 * One Zen garden desk: a wind chime of its own over a corner of the garden.
 * Thinking is still air and a stray chime, writing a breeze that sets the
 * chime ringing, and each tool is the garden's water or gravel at work
 * (drops, a skipped stone, the rake, water pouring into bamboo; a long run
 * is the shishi-odoshi filling). Signals: the chime asks a question, a rin
 * asks for approval, the shishi-odoshi knocks when a turn is done, a stone
 * drops into the pond when one fails.
 *
 * Every running state recurs through the kit's pacer (the liveness rule);
 * nothing is held for the state. A figure begun by the pacer starts all its
 * sounds within a second; the slow circular rake of compacting is split into
 * its two strokes. The call sounds only on the `call` signal and is repeated
 * by the kit's recaller, then the wait is quiet. A state taken up from a
 * snapshot (`restore`) starts no entry: its texture just resumes.
 * @module extensions/juggler-core/sounds/zen-garden/performer
 */

/**
 * How far each bus's voices sit above the kit's level for their class, in dB.
 * The kit's levels name one voice's peak; Orrery's chords, overlapping notes
 * and long hall reach further, and these bring the Zen garden's measured bus
 * peaks (the conformance suite's notes) level with Orrery's.
 */
const LIFT = Object.freeze({ texture: 3.5, gesture: 5.5, signal: 7 });

/**
 * One voice's peak level before the room, in dB: the kit's shared levels, and
 * the garden's own voices placed among them. The chimes and the breeze stay
 * at colour level, under the water and the gravel; the breeze stays under the
 * chimes it moves.
 */
const DB = Object.freeze({
  ...LEVELS,
  chime: LEVELS.colour + LIFT.texture,
  cluster: LEVELS.colour + 1 + LIFT.texture,
  breeze: LEVELS.colour - 5 + LIFT.texture,
  drop: LEVELS.texture - 1 + LIFT.texture,
  plink: LEVELS.texture - 2 + LIFT.texture,
  rake: LEVELS.texture - 4 + LIFT.texture,
  pour: LEVELS.texture - 3 + LIFT.texture,
  drip: LEVELS.texture - 2 + LIFT.texture,
  gurgle: LEVELS.colour + LIFT.texture,
  gesture: LEVELS.gesture + LIFT.gesture,
  enter: LEVELS.enter + LIFT.gesture,
  call: LEVELS.call + LIFT.signal,
  signal: LEVELS.signal + LIFT.signal,
  quiet: LEVELS.quiet + LIFT.signal,
});

/** @typedef {keyof typeof DB} LevelClass */

/** Seconds between a stalled desk's drips (inside the kit's `STALLED_GAP`). */
const DRIP_EVERY = 12;

/** The question: A4, B4, E5, rising and left on the second degree. */
const QUESTION_MIDIS = Object.freeze([69, 71, 76]);
/** The answer: E5 falling to the tonic, D5. */
const ANSWER_MIDIS = Object.freeze([76, 74]);
/** The rin: D5. */
const RIN_MIDI = 74;
/** The low bubbles of a gurgle: A3 to E4. */
const LOW_NOTES = Object.freeze(scaleNotes(SCALES.pentatonic, 57, 64));
/** The bubbles of water spilling: A4 to A5. */
const SPILL_NOTES = Object.freeze(scaleNotes(SCALES.pentatonic, 69, 81));
/** The materials a chime may be made of. */
const MATERIAL_NAMES = /** @type {const} */ (['bamboo', 'brass', 'glass', 'clay']);
/** The highest note a chime plays: A6, the last in the key inside the band. */
const TOP = Math.floor(12 * Math.log2(MAX_HZ / 440) + 69);
/** The highest note water starts on: D6, so a bubble's rise stays in the band too. */
const WATER_TOP = 86;

/**
 * @param {number} x
 * @param {number} lo
 * @param {number} hi
 * @returns {number} `x` within [lo, hi].
 */
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/**
 * @param {number} a
 * @param {number} b
 * @param {number} k
 * @returns {number} `a` to `b` by `k`.
 */
const lerp = (a, b, k) => a + (b - a) * k;

/**
 * `notes` raised by `octaves` where the band allows: as many octaves as leave
 * at least `least` of them at or under `top`, and only those.
 * @param {number[]} notes
 * @param {number} octaves
 * @param {number} [top] - The highest note allowed.
 * @param {number} [least] - How many must be left.
 * @returns {number[]} The notes.
 */
function raised(notes, octaves, top = TOP, least = 3) {
  for (let up = octaves; up > 0; up--) {
    const kept = notes.map((m) => m + 12 * up).filter((m) => m <= top);
    if (kept.length >= least) return kept;
  }
  return notes.filter((m) => m <= top);
}

/**
 * A desk's corner of the garden, from its seed alone. A sub-thread hangs a
 * smaller chime of its parent's material: its notes an octave up, its drops
 * higher, its marks sparser.
 * @typedef {object} GardenPersona
 * @property {import('./voices.js').Material} material - What its chime is made of.
 * @property {number[]} chimes - The chime's notes (MIDI, in the key), ascending.
 * @property {number} wind - Its wind's tempo: above 1 quicker, below slower.
 * @property {number[]} drips - The notes its drops fall on (MIDI, in the key).
 * @property {number[]} fill - The notes a pipe filling rises through.
 * @property {number} tock - The shishi-odoshi's note (MIDI, in the key).
 * @property {number} tonic - The singing bowl's note: D.
 * @property {number} sparse - How much sparser its marks are (1 for a top-level desk).
 */

/**
 * @param {(seed: string) => import('juggler/soundscape').SoundRng} rngOf - Seeded randomness.
 * @param {string} seed - The desk's seed.
 * @param {{ parentSeed?: string, depth?: number }} options - Its relations.
 * @returns {GardenPersona} The persona.
 */
export function gardenPersona(rngOf, seed, options) {
  const rel = relation(seed, options);
  const r = rngOf(`zen-garden:${rel.material}`);
  const material = r.pick(MATERIAL_NAMES);
  const register = deskRegister(r, { lo: 62, hi: 74, count: 8 });
  const drip = r.pick(scaleNotes(SCALES.pentatonic, 66, 76));
  const pent = scaleNotes(SCALES.pentatonic, 40, 100);
  const at = pent.indexOf(drip);
  const drips = [pent[at - 1] ?? drip, drip, pent[at + 1] ?? drip];
  const fillFrom = r.pick(scaleNotes(SCALES.pentatonic, 62, 69));
  const fill = pent.slice(pent.indexOf(fillFrom), pent.indexOf(fillFrom) + 6);
  return {
    material,
    chimes: raised(register, rel.octaves),
    wind: r.range(0.75, 1.3),
    drips: raised(drips, rel.octaves, WATER_TOP, 1),
    fill: raised(fill, rel.octaves, WATER_TOP),
    tock: raised([r.pick([66, 69, 71])], rel.octaves, WATER_TOP, 1)[0] ?? 69,
    tonic: 62 + 12 * Math.min(1, rel.octaves),
    sparse: 1 + 0.35 * rel.depth,
  };
}

/**
 * @typedef {object} ZenGardenPerformer
 * @property {import('juggler/soundscape').SoundPerformer} api - What the room calls.
 * @property {(until: number) => void} tick - Schedule texture and recalls up to `until`.
 */

/**
 * One desk's corner of the garden.
 * @param {import('./ensemble.js').ZenGardenShared} shared - What the desks share.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its buses and relations.
 * @param {() => void} onDispose - Called once when it is disposed.
 * @returns {ZenGardenPerformer} The performer.
 */
export function createPerformer(shared, seed, options, onDispose) {
  const { ctx } = shared;
  const { buses } = options;
  const gp = gardenPersona(shared.rng, seed, options);
  const rng = shared.rng(`zen-garden:perform:${seed}`);

  // Texture rings in a garden of its own so its tail ducks with it; gestures
  // and signals, which the room never ducks, share one that feeds the signal bus.
  const tex = routeInto(buses.texture, shared.garden);
  const cue = routeInto(buses.signal, shared.garden);
  const gestDry = gain(ctx);
  gestDry.connect(buses.gesture);
  /** @type {import('juggler/soundscape-kit').Dest} */
  const gest = { dry: gestDry, wet: cue.wet };
  // The slow circular rake crosses the garden: left, middle, right.
  const pans = [-0.6, 0, 0.6].map((p) => {
    const pan = ctx.createStereoPanner();
    pan.pan.value = p;
    pan.connect(tex.dry);
    return pan;
  });
  /** @type {import('juggler/soundscape-kit').Dest[]} */
  const across = pans.map((pan) => ({ dry: pan, wet: tex.wet }));
  const nodes = [...tex.nodes, ...cue.nodes, gestDry, ...pans];

  let state = 'idle';
  let busy = 0.3;
  /** Where the chime's last note was, in `gp.chimes`. */
  let note = Math.floor(gp.chimes.length / 2);
  /** Which step of a figure split into steps comes next (0 at a state's start). */
  let phase = 0;
  let disposed = false;

  /**
   * @param {LevelClass} cls
   * @param {number} [extra]
   * @returns {number} Linear peak level for a voice of that class.
   */
  const db = (cls, extra = 0) => dbToGain(DB[cls] + extra);
  /**
   * @param {number} x
   * @param {number} frac
   * @returns {number} `x` varied by ±frac of itself.
   */
  const jitter = (x, frac) => x * (1 + frac * (2 * rng.next() - 1));
  /** @returns {number} How far apart texture spreads for the crowd, and for a sub-thread. */
  const spread = () => gp.sparse / Math.sqrt(shared.density());
  /** @returns {number} The chime's next note: a step or two from the last, as a chime swings. */
  const nextChime = () => {
    const step = rng.pick([-2, -1, 1, 1, 2]);
    let i = note + step;
    if (i < 0 || i >= gp.chimes.length) i = note - step;
    note = clamp(i, 0, gp.chimes.length - 1);
    return gp.chimes[note] ?? 74;
  };
  /**
   * @param {number} n
   * @returns {number[]} `n` of the chime's notes, falling, from somewhere near its top.
   */
  const falling = (n) => {
    const top = rng.int(Math.min(gp.chimes.length - 1, n - 1), gp.chimes.length - 1);
    return Array.from({ length: n }, (_, k) => gp.chimes[Math.max(0, top - k)] ?? 69);
  };

  // ── Texture: one mark per step; the pacer calls a step only while the
  // desk's loop runs, soon enough to keep the liveness rule. ──────────────

  /**
   * Thinking and preparing: still air, a single chime now and then, oftener
   * when busy, and once in a while a breath of breeze.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function stillAir(t) {
    v.chime(ctx, tex, { when: t, gain: db('chime') * jitter(1, 0.15), midi: nextChime(), material: gp.material });
    if (rng.chance(0.2)) v.breeze(ctx, tex, { when: t, gain: db('breeze', -4), length: rng.range(1.5, 2.4), hz: 520, rng });
    return t + (lerp(6, 2.2, busy) * spread() * jitter(1, 0.25)) / gp.wind;
  }

  /**
   * Writing: the breeze rises and sets the chime ringing in loose clusters,
   * denser when busy.
   * @param {number} t
   * @returns {number} When the next gust is due.
   */
  function windChimes(t) {
    v.breeze(ctx, tex, { when: t, gain: db('breeze') * lerp(0.7, 1, busy), length: rng.range(2, 3.2), hz: rng.range(500, 700), rng });
    const n = rng.int(2, busy > 0.5 ? 4 : 3);
    let at = t + rng.range(0.1, 0.25);
    for (let k = 0; k < n; k++) {
      v.chime(ctx, tex, { when: at, gain: db('cluster', -1.5 * k) * jitter(1, 0.15), midi: nextChime(), material: gp.material });
      at += rng.range(0.1, 0.2);
    }
    return t + (lerp(3.6, 1.4, busy) * spread() * jitter(1, 0.2)) / gp.wind;
  }

  /**
   * Reading: a steady trickle of drops.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function trickle(t) {
    const n = rng.int(1, 3);
    let at = t;
    for (let k = 0; k < n; k++) {
      v.drop(ctx, tex, { when: at, gain: db('drop', -1.5 * k) * jitter(1, 0.12), midi: rng.pick(gp.drips), rise: rng.range(0.35, 0.55), decay: rng.range(0.09, 0.13) });
      at += rng.range(0.14, 0.3);
    }
    return t + lerp(1.5, 0.7, busy) * spread() * jitter(1, 0.25);
  }

  /**
   * Searching, and the web: a stone skipped across the pond, near or far.
   * @param {number} t
   * @param {boolean} distant
   * @returns {number} When the next is due.
   */
  function skipping(t, distant) {
    v.skip(ctx, tex, { when: t, gain: db('plink', distant ? -4 : 0), midis: falling(rng.int(3, 5)), rng, distant });
    return t + rng.range(1.8, 3.2) * spread();
  }

  /**
   * Editing: rake strokes, now and then drawn back again at once.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function raking(t) {
    v.rake(ctx, tex, { when: t, gain: db('rake') * jitter(1, 0.1), rng });
    if (rng.chance(0.35)) v.rake(ctx, tex, { when: t + 0.5, gain: db('rake', -2), rng, from: 1700, to: 2600, length: 0.35 });
    return t + rng.range(0.8, 1.7) * spread();
  }

  /**
   * Run: water pours into a bamboo pipe, gurgling up as it fills.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function pouring(t) {
    v.pour(ctx, tex, { when: t, gain: db('pour'), notes: gp.fill, rng, length: rng.range(0.6, 0.9) });
    return t + rng.range(1.2, 2.1) * spread();
  }

  /**
   * Long run: the shishi-odoshi filling: a drip every few seconds, rising as
   * it fills, and now and then a slow gurgle.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function filling(t) {
    const midi = gp.fill[Math.min(gp.fill.length - 1, Math.floor(phase / 4))] ?? 64;
    phase++;
    v.drop(ctx, tex, { when: t, gain: db('drip'), midi, rise: 0.4, decay: 0.12 });
    if (phase % 2 === 0) v.gurgle(ctx, tex, { when: t + rng.range(0.3, 0.5), gain: db('gurgle'), notes: [...LOW_NOTES], rng });
    return t + rng.range(2.4, 3.8);
  }

  /**
   * Compacting: the slow circular rake, out across the garden and back,
   * each half its own step.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function circling(t) {
    const out = phase % 2 === 0;
    phase++;
    v.rake(ctx, tex, {
      when: t, gain: db('rake', -1), rng, length: 0.9, from: out ? 1500 : 2400, to: out ? 2400 : 1500,
      dests: out ? across : [...across].reverse(),
    });
    return out ? t + 1 : t + rng.range(1.8, 2.8);
  }

  /**
   * Retrying: a drop, a pause, and a second drop that comes late.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function hesitant(t) {
    const midi = rng.pick(gp.drips);
    v.drop(ctx, tex, { when: t, gain: db('drip'), midi });
    v.drop(ctx, tex, { when: t + rng.range(0.75, 0.95), gain: db('drip', -1.5), midi });
    return t + rng.range(2.6, 3.4);
  }

  /**
   * One step of the current state's texture.
   * @param {number} t
   * @returns {number} When the next step is due.
   */
  function textureStep(t) {
    switch (state) {
      case 'thinking':
      case 'preparing': return stillAir(t);
      case 'writing': return windChimes(t);
      case 'search': return skipping(t, false);
      case 'web': return skipping(t, true);
      case 'edit': return raking(t);
      case 'run': return pouring(t);
      case 'long': return filling(t);
      case 'compacting': return circling(t);
      case 'retrying': return hesitant(t);
      case 'stalled':
        v.drop(ctx, tex, { when: t, gain: db('drip', -2), midi: gp.drips[0] ?? 69, decay: 0.13 });
        return t + DRIP_EVERY;
      default: return trickle(t); // read, other, and a state a later version adds
    }
  }

  const pacer = createPacer({ step: textureStep });
  const recaller = createRecaller({ play: (when, n, kind) => call(kind === 'approval' ? 'approval' : 'question', when, n) });

  // ── Gestures ──────────────────────────────────────────────────────────

  /**
   * @param {string} kind
   * @param {number} when
   * @param {import('juggler/soundscape').GestureDetail} [detail]
   */
  function gesture(kind, when, detail) {
    const g = db('gesture');
    switch (kind) {
      case 'start:read':
      case 'start:other':
        shared.drop(gest, { when, gain: g, midi: rng.pick(gp.drips), rise: 0.5 });
        break;
      case 'start:search':
        v.skip(ctx, gest, { when, gain: g * 0.9, midis: falling(rng.int(3, 4)), rng });
        break;
      case 'start:web':
        v.skip(ctx, gest, { when, gain: g * 0.7, midis: falling(rng.int(3, 4)), rng, distant: true });
        break;
      case 'start:edit':
        v.rake(ctx, gest, { when, gain: g * 0.8, rng });
        break;
      case 'start:run':
        v.pour(ctx, gest, { when, gain: db('enter', -2.5), notes: gp.fill.slice(0, 3), rng, length: 0.5 });
        break;
      case 'end:run':
        if (!detail?.ok) v.splash(ctx, gest, { when, gain: g, rng });
        else if (detail.long || state === 'long') {
          // The shishi-odoshi, full at last, tips.
          shared.bambooKnock(gest, { when, gain: g, midi: gp.tock });
          v.spill(ctx, gest, { when: when + 0.05, gain: g * 0.5, notes: [...SPILL_NOTES], rng });
        } else {
          shared.bambooKnock(gest, { when, gain: g * 0.8, midi: gp.tock });
        }
        break;
      default:
        return;
    }
    shared.log({ t: when, cls: 'gesture', kind, played: true });
  }

  // ── Signals ───────────────────────────────────────────────────────────

  /**
   * The call: the chime's rising question, left unresolved, or the rin for
   * an approval. A recall is the same, softer each time.
   * @param {'question'|'approval'} kind
   * @param {number} when
   * @param {number} n - 0 for the call, then each recall.
   */
  function call(kind, when, n) {
    const g = n === 0 ? db('call') : db('quiet', -2 * (n - 1));
    if (kind === 'question') v.phrase(ctx, cue, { when, gain: g, midis: [...QUESTION_MIDIS] });
    else shared.rin(cue, { when, gain: g, midi: RIN_MIDI });
    shared.log({ t: when, cls: 'signal', kind: n ? `recall:${kind}` : `waiting:${kind}`, played: true });
  }

  /**
   * @param {string} kind - One of SOUND_SIGNALS.
   * @param {number} when
   * @param {string|{strain: number}} [detail]
   */
  function signal(kind, when, detail) {
    switch (kind) {
      case 'call':
        // A turn that came to rest has its own done/failed/cancelled.
        if (detail !== 'question' && detail !== 'approval') return;
        recaller.call(when, detail);
        return;
      case 'answered':
        recaller.cancel();
        v.phrase(ctx, cue, { when, gain: db('quiet'), midis: [...ANSWER_MIDIS], gap: 0.22 });
        break;
      case 'stalled':
        v.bowl(ctx, cue, { when, gain: db('signal', -3), midi: gp.tonic });
        break;
      case 'frustrated': {
        const strain = typeof detail === 'object' ? detail.strain : 3;
        v.gust(ctx, cue, { when, gain: db('signal', -4), strain, midis: gp.chimes, material: gp.material, rng });
        break;
      }
      case 'done':
        recaller.cancel();
        shared.bambooKnock(cue, { when, gain: db('signal', -2), midi: gp.tock });
        // Its echo off the hillside, darker and farther.
        v.knock(ctx, cue, { when: when + 0.34, gain: db('signal', -13), midi: gp.tock, wet: 0.8 });
        v.spill(ctx, cue, { when: when + 0.1, gain: db('signal', -9), notes: [...SPILL_NOTES], rng });
        break;
      case 'failed': {
        recaller.cancel();
        // After a call, the most noticeable thing here, as in Orrery.
        v.stone(ctx, cue, { when, gain: db('call', -1), rng });
        const midi = gp.chimes[Math.min(2, gp.chimes.length - 1)] ?? 69;
        v.chime(ctx, cue, { when: when + 0.55, gain: db('signal', -3), midi, material: gp.material, cents: 16 });
        v.chime(ctx, cue, { when: when + 0.62, gain: db('signal', -3), midi, material: gp.material, cents: -16 });
        break;
      }
      case 'cancelled':
        recaller.cancel();
        v.rake(ctx, cue, { when, gain: db('quiet'), rng, length: 0.22, from: 1400, to: 1000, wet: 0.05 });
        break;
      default:
        return;
    }
    shared.log({ t: when, cls: 'signal', kind, played: true });
  }

  /** @type {import('juggler/soundscape').SoundPerformer} */
  const api = {
    setState(next, when, { prev }) {
      if (disposed) return;
      const was = state;
      state = next;
      if (was === 'waiting' && next !== 'waiting') recaller.cancel();
      pacer.set(next, when);
      if (next !== was) {
        phase = 0;
        // A stall marks itself with its signal, so its drips wait for it.
        if (next === 'stalled') pacer.resume(when + DRIP_EVERY);
        else pacer.resume(when + rng.range(0.15, 0.4));
      }
      shared.log({ t: when, cls: 'state', kind: `${prev ?? was} → ${next}`, played: true });
    },

    gesture(kind, when, detail) {
      if (!disposed) gesture(kind, when, detail);
    },

    signal(kind, when, detail) {
      if (!disposed) signal(kind, when, detail);
    },

    setLevels(busyness) {
      busy = clamp(busyness, 0, 1);
    },

    restore(snap, when) {
      if (disposed) return;
      state = snap.state;
      busy = clamp(snap.busyness, 0, 1);
      phase = 0;
      recaller.cancel();
      pacer.set(state, when);
      pacer.resume(state === 'stalled' ? when + DRIP_EVERY : when + 0.1);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      recaller.cancel();
      pacer.stop();
      for (const n of nodes) n.disconnect();
      onDispose();
    },
  };

  return {
    api,
    tick(until) {
      if (disposed) return;
      recaller.tick(until);
      pacer.tick(until);
    },
  };
}
