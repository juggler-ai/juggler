//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import {
  strike, hold, dbToGain, routeInto, gain, LEVELS, createPacer, createRecaller,
  melodicPcs, notesIn, nearest, rootPc, pcOf,
} from 'juggler/soundscape-kit';

/**
 * One Orrery desk: an instrument in the shared harmony. Work is melody whose
 * density follows busyness, and each activity has a section of its own;
 * tools are short figures; signals are harmonic events — a call that hangs on
 * a suspension until answered, a cadence for done, a harsh unresolved cluster
 * for a failed turn, a beating drone for a stall, a sagging cluster for
 * repeated failure. Nothing imitates a person or an office.
 *
 * Nothing is held for as long as a state lasts: a wait or a stall can last an
 * hour. The hang under a call and the stall's drone sound for a few seconds and
 * fade; a call is repeated by the kit's recaller and then the wait is quiet.
 * Every running state keeps intermittent texture, paced by the kit's pacer (the
 * liveness rule): a run ticks softly on the root, compacting keeps folding
 * down the chord, a retry keeps catching its breath, and a stall is marked
 * every {@link SKIP_EVERY} seconds by a single note. A state taken up from a
 * snapshot (`restore`) was not heard to begin, so it starts nothing held: a
 * wait already standing is silent. The call sounds only on the `call` signal,
 * the alert's, never on a wait alone, so a wait the user is already looking at
 * is quiet.
 * @module extensions/juggler-core/sounds/orrery/performer
 */

/**
 * What every desk shares, from the ensemble.
 * @typedef {object} OrreryShared
 * @property {BaseAudioContext} ctx - The context.
 * @property {import('./harmony.js').Conductor} conductor - The shared harmony.
 * @property {AudioBuffer} hall - The hall's impulse response.
 * @property {(seed: string) => import('juggler/soundscape').SoundRng} rng - Seeded randomness.
 * @property {(entry: object) => void} log - Diagnostic log.
 * @property {() => number} density - Texture rate scale for the current crowd (1 alone).
 */

/**
 * One voice's peak level before the room, in dB: the kit's shared levels, and
 * Orrery's own voices placed among them.
 */
export const DB = Object.freeze({
  ...LEVELS,
  thinking: LEVELS.colour,
  pendulum: -26,
  hang: LEVELS.faint,
  drone: -26,
});

/** @typedef {keyof typeof DB} LevelClass */

/** Seconds the hang under a call sounds before it fades. */
const HANG_FOR = 6;
/** Seconds the stall's drone sounds before it fades. */
const DRONE_FOR = 6;
/** Seconds between the stall's skips while it lasts (inside the kit's `STALLED_GAP`). */
const SKIP_EVERY = 12;

/** Seconds a tool section plays on into the ordinary work that follows it. */
const LINGER = 1.6;
const TOOL_SECTIONS = ['read', 'search', 'edit'];
const WORK_STATES = ['writing', 'thinking', 'preparing'];

const PERSONA_TIMBRES = /** @type {const} */ (['glass', 'felt', 'mallet', 'kalimba']);
const CONTOURS = /** @type {const} */ (['steps', 'thirds', 'arches']);
const CELLS = [[1, 1, -1], [2, -1, 1], [-1, -1, 2], [1, 2, -1], [0, 2, -1], [-2, 1, 1]];
const SCANS = [[0, 1, 2, 1], [0, 2, 1, 2], [0, 1, 0, 2], [2, 1, 0, 1]];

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
 * A desk's musical character.
 * @typedef {object} MusicalPersona
 * @property {typeof PERSONA_TIMBRES[number]} timbre - Its instrument while writing.
 * @property {number} lo - Bottom of its register (MIDI).
 * @property {number} hi - Top of its register (MIDI).
 * @property {number} tempo - Tempo scale.
 * @property {number} swing - Swing amount.
 * @property {typeof CONTOURS[number]} contour - Melodic habit.
 * @property {number[]} cell - A motif that opens some phrases.
 * @property {number[]} scan - Reading's ostinato shape.
 */

/**
 * A desk's character, from its seed alone, so a conversation always sounds
 * like itself. A sub-thread plays its parent's instrument.
 * @param {(seed: string) => import('juggler/soundscape').SoundRng} rngOf - Seeded randomness.
 * @param {string} seed - The desk's seed.
 * @param {string} [parentSeed] - Its parent's seed, for a sub-thread.
 * @returns {MusicalPersona} The persona.
 */
function musicalPersona(rngOf, seed, parentSeed) {
  const r = rngOf(`orrery:${seed}`);
  const lo = 55 + r.int(0, 12);
  const own = r.pick(PERSONA_TIMBRES);
  return {
    timbre: parentSeed ? rngOf(`orrery:${parentSeed}`).pick(PERSONA_TIMBRES) : own,
    lo,
    hi: lo + 16,
    tempo: r.range(0.8, 1.2),
    swing: r.pick([0.08, 0.16, 0]),
    contour: r.pick(CONTOURS),
    cell: r.pick(CELLS),
    scan: r.pick(SCANS),
  };
}

/**
 * @typedef {object} OrreryPerformer
 * @property {import('juggler/soundscape').SoundPerformer} api - What the room calls.
 * @property {(until: number) => void} tick - Schedule texture and recalls up to `until`.
 */

/**
 * One desk's instrument.
 * @param {OrreryShared} shared - What the desks share.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its buses and relations.
 * @param {() => void} onDispose - Called once when it is disposed.
 * @returns {OrreryPerformer} The performer.
 */
export function createPerformer(shared, seed, { buses, parentSeed }, onDispose) {
  const { ctx, conductor } = shared;
  const mp = musicalPersona(shared.rng, seed, parentSeed);
  const rng = shared.rng(`perform:${seed}`);

  // Texture has a hall of its own so its tail ducks with it; gestures and
  // signals, which the room never ducks, share one that feeds the signal bus.
  const tex = routeInto(buses.texture, shared.hall);
  const cue = routeInto(buses.signal, shared.hall);
  const gestDry = gain(ctx);
  gestDry.connect(buses.gesture);
  const texDest = tex;
  /** @type {import('juggler/soundscape-kit').Dest} */
  const gestDest = { dry: gestDry, wet: cue.wet };
  const sigDest = cue;
  const nodes = [...tex.nodes, ...cue.nodes, gestDry];

  let state = 'idle';
  let busy = 0.3;
  let phraseLeft = 0;
  let phraseNotes = 0;
  let cellAt = -1;
  let arch = 1;
  /** @type {number|null} */
  let last = null;
  let pendulumI = 0;
  /** @type {{ handle: import('juggler/soundscape-kit').HeldTone, base: number, third: number, fadeAt: number, faded: boolean }|null} */
  let hang = null;
  /** @type {import('juggler/soundscape-kit').HeldTone|null} */
  let drone = null;
  let droneFadeAt = Infinity;
  let stallMidi = 0;
  let runI = 0;
  let scanAt = 0;
  let scanBase = 0;
  let groupLeft = 0;
  /** @type {string|null} */
  let lingerState = null;
  let lingerUntil = -Infinity;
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
  /**
   * @param {number} when
   * @returns {number} The root pitch class sounding at `when`.
   */
  const root = (when) => rootPc(conductor.at(when).chord);
  /**
   * @param {number} when
   * @param {number} [lo]
   * @param {number} [hi]
   * @returns {number[]} Melody notes in range on the chord at `when`.
   */
  const tones = (when, lo = mp.lo, hi = mp.hi) => {
    const h = conductor.at(when);
    return notesIn(melodicPcs(h.chord, h.suspended), lo, hi);
  };
  /**
   * @param {number[]} list
   * @param {number} i
   * @returns {number} The note at `i`, clamped into the list.
   */
  const note = (list, i) => list[clamp(i, 0, list.length - 1)] ?? mp.lo;
  /**
   * @param {number[]} list
   * @param {number} m
   * @returns {number} Index of the note nearest `m`.
   */
  const nearestIdx = (list, m) => {
    let best = 0;
    for (let i = 1; i < list.length; i++) if (Math.abs(note(list, i) - m) < Math.abs(note(list, best) - m)) best = i;
    return best;
  };
  /**
   * @param {string} kind
   * @param {number} when
   * @param {object} [extra]
   */
  const logSig = (kind, when, extra = {}) => {
    shared.log({ t: when, cls: 'signal', kind, played: true, ...extra });
  };

  /** @returns {number} The next melodic step in the persona's habit. */
  function contourStep() {
    if (mp.contour === 'thirds') return rng.pick([2, -2, 1, -1, 0, 2]);
    if (mp.contour === 'arches') {
      if (rng.chance(0.3)) arch = -arch;
      return arch * rng.pick([1, 1, 2]);
    }
    return rng.pick([1, -1, 1, -1, 2, -2]);
  }

  /**
   * @param {number} when
   * @returns {number} The next melody note.
   */
  function nextPitch(when) {
    const list = tones(when);
    let i = last === null ? Math.floor(list.length / 2) : nearestIdx(list, last);
    const step = cellAt >= 0 && cellAt < mp.cell.length ? mp.cell[cellAt++] ?? 0 : contourStep();
    i += step;
    if (i < 0) i = -i;
    if (i >= list.length) i = 2 * (list.length - 1) - i;
    last = note(list, i);
    return last;
  }

  // Each activity has its own section: register band, instrument, articulation
  // and rhythm all differ, so they are told apart on four cues, not by density.
  // The persona shifts every band by a few semitones and sets the tempo, so
  // desks stay apart within an activity; its own instrument is kept for writing.
  const off = Math.round((mp.lo - 61) / 2);
  const BAND = {
    read: [43 + off, 55 + off],
    search: [55 + off, 71 + off],
    edit: [62 + off, 77 + off],
    think: [72 + off, 86 + off],
  };
  /**
   * @param {keyof typeof BAND} name
   * @param {number} t
   * @returns {number[]} The section's notes on the chord at `t`.
   */
  const band = (name, t) => tones(t, BAND[name][0] ?? mp.lo, BAND[name][1] ?? mp.hi);

  /**
   * Writing: one note of melodic work; density and decay follow busyness.
   * @param {number} t
   * @returns {number} When the next note is due.
   */
  function phraseNote(t) {
    const bz = busy;
    const density = shared.density();
    const rate = lerp(0.7, 3.2, bz) * mp.tempo * density;
    let first = false;
    if (phraseLeft <= 0) {
      phraseLeft = rng.int(3, 4 + Math.round(4 * bz));
      phraseNotes = 0;
      cellAt = rng.chance(0.4) ? 0 : -1; // the persona's motif opens some phrases
      first = true;
    }
    const vel = db('texture') * (first ? 1 : 0.78) * jitter(1, 0.12);
    strike(ctx, texDest, { when: t, midi: nextPitch(t), vel, timbre: mp.timbre, wet: 0.35, decayScale: lerp(1.25, 0.8, bz) });
    phraseLeft--;
    phraseNotes++;
    let step = (1 / rate) * (phraseNotes % 2 ? 1 + mp.swing : 1 - mp.swing);
    if (phraseLeft <= 0) step += rng.range(1.0, 3.0) * lerp(1.8, 0.7, bz) / Math.sqrt(density);
    return t + step * jitter(1, 0.06);
  }

  /**
   * Thinking: high sine swells with no attack, fading in and out, sometimes a fifth.
   * @param {number} t
   * @returns {number} When the next swell is due.
   */
  function thinkNote(t) {
    const list = band('think', t);
    const i = rng.int(0, list.length - 1);
    const level = db('thinking') * jitter(1, 0.15);
    const midis = rng.chance(0.3) && i >= 3 ? [note(list, i), note(list, i - 3)] : [note(list, i)];
    const swell = hold(ctx, texDest, { when: t, midis, level: level / Math.sqrt(midis.length), attack: 0.8, wave: 'sine', detuneCents: 5, lowpass: 2400, wet: 0.6 });
    swell.release(t + 1.1, 2.4);
    return t + rng.range(2.2, 4.2) / Math.sqrt(shared.density());
  }

  /**
   * Reading: an even, dry ostinato low down, in groups, like scanning lines.
   * @param {number} t
   * @returns {number} When the next note is due.
   */
  function readNote(t) {
    const list = band('read', t);
    if (groupLeft <= 0) {
      groupLeft = rng.int(6, 10);
      scanAt = 0;
      scanBase = rng.int(0, Math.max(0, list.length - 3));
    }
    const m = note(list, scanBase + (mp.scan[scanAt++ % mp.scan.length] ?? 0));
    strike(ctx, texDest, { when: t, midi: m, vel: db('texture', -1) * jitter(1, 0.05), timbre: 'pluck', wet: 0.12 });
    groupLeft--;
    const step = 0.3 / mp.tempo;
    return t + (groupLeft > 0 ? step : step + rng.range(1.2, 2.5) / Math.sqrt(shared.density()));
  }

  /**
   * Searching: quick upward sweeps from a new place each time, then a pause.
   * @param {number} t
   * @returns {number} When the next sweep is due.
   */
  function searchSweep(t) {
    const list = band('search', t);
    const start = rng.int(0, Math.max(0, list.length - 5));
    for (let k = 0; k < 5; k++) {
      strike(ctx, texDest, { when: t + k * 0.085, midi: note(list, start + k), vel: db('texture', -2) * (0.7 + 0.08 * k), timbre: 'pluck', wet: 0.15 });
    }
    return t + 0.45 + rng.range(1.0, 2.2) / Math.sqrt(shared.density());
  }

  /**
   * Editing: wood-block dyads in thirds, in pairs: tok-tok, rest.
   * @param {number} t
   * @returns {number} When the next pair is due.
   */
  function editPair(t) {
    const list = band('edit', t);
    const i = rng.int(0, Math.max(0, list.length - 4));
    const v = db('texture', -3.5);
    for (const [dt, k, a] of /** @type {[number, number, number][]} */ ([[0, i, 1], [0.16 / mp.tempo, i + 1, 0.8]])) {
      strike(ctx, texDest, { when: t + dt, midi: note(list, k), vel: v * a, timbre: 'wood', wet: 0.2 });
      strike(ctx, texDest, { when: t + dt + 0.006, midi: note(list, k + 2), vel: v * a * 0.7, timbre: 'wood', wet: 0.2 });
    }
    return t + rng.range(0.7, 1.4) / mp.tempo / Math.sqrt(shared.density());
  }

  /**
   * Preparing: a soft low swell now and then.
   * @param {number} t
   * @returns {number} When the next swell is due.
   */
  function sparseNote(t) {
    const list = band('read', t);
    const swell = hold(ctx, texDest, { when: t, midis: [rng.pick(list)], level: db('thinking', -2), attack: 1.2, wave: 'sine', lowpass: 900, wet: 0.5 });
    swell.release(t + 1.4, 2.5);
    return t + rng.range(5, 8);
  }

  /**
   * Web: a faint high glint now and then, mostly hall.
   * @param {number} t
   * @returns {number} When the next glint is due.
   */
  function webNote(t) {
    const list = tones(t, mp.lo + 14, mp.hi + 12);
    strike(ctx, texDest, { when: t, midi: rng.pick(list), vel: db('gesture', -4), timbre: 'glass', wet: 0.9, decayScale: 1.4 });
    return t + rng.range(3.5, 6);
  }

  /**
   * Long run: a slow pendulum between the root and the fifth below it.
   * @param {number} t
   * @returns {number} When the next swing is due.
   */
  function pendulumNote(t) {
    const r = root(t);
    const midi = pendulumI % 2 ? nearest(pcOf(r + 7), 45) : nearest(r, 50);
    const accent = pendulumI === 0 ? 2.5 : 0; // the first swing is the entry cue
    strike(ctx, texDest, { when: t, midi, vel: db('pendulum', accent) * jitter(1, 0.08), timbre: 'mallet', wet: 0.4, decayScale: 1.3 });
    pendulumI++;
    return t + 2.4 * jitter(1, 0.04);
  }

  /**
   * Run: a soft muted tick low on the root, slower than the long run's
   * pendulum, which takes over if the run goes long.
   * @param {number} t
   * @returns {number} When the next tick is due.
   */
  function runTick(t) {
    const r = root(t);
    const midi = runI % 3 === 2 ? nearest(pcOf(r + 7), 45) : nearest(r, 50);
    strike(ctx, texDest, { when: t, midi, vel: db('pendulum', -6) * jitter(1, 0.08), timbre: 'mallet', wet: 0.3, decayScale: 0.7 });
    runI++;
    return t + rng.range(3, 4.5);
  }

  /**
   * Compacting: the entry's fold, smaller — three soft notes falling through the chord.
   * @param {number} t
   * @returns {number} When the next fold is due.
   */
  function foldNote(t) {
    const list = tones(t, mp.lo - 5, mp.hi + 5);
    const top = rng.int(3, Math.max(3, list.length - 1));
    for (let k = 0; k < 3; k++) {
      strike(ctx, texDest, { when: t + k * 0.11, midi: note(list, top - k), vel: db('thinking', -2) * (1 - k * 0.15), timbre: 'felt', wet: 0.6 });
    }
    return t + rng.range(4, 6);
  }

  /**
   * Retrying: the entry's breath caught again, softer, on the open fifth.
   * @param {number} t
   * @returns {number} When the next breath is due.
   */
  function breathNote(t) {
    const m = nearest(root(t), 52);
    const s = hold(ctx, texDest, { when: t, midis: [m, m + 7], level: db('thinking', -2), attack: 1.1, curve: 'exp', wave: 'triangle', lowpass: 900, wet: 0.5 });
    s.release(t + 1.15, 0.3);
    return t + rng.range(5, 7);
  }

  /**
   * One step of the current section's texture. The pacer calls it only in a
   * running state, and soon enough to keep the liveness rule.
   * @param {number} t
   * @returns {number} When the next step is due.
   */
  function textureStep(t) {
    const section = t < lingerUntil ? lingerState : state;
    switch (section) {
      case 'writing': return phraseNote(t);
      case 'edit': return editPair(t);
      case 'read':
      case 'other': return readNote(t);
      case 'search': return searchSweep(t);
      case 'thinking': return thinkNote(t);
      case 'preparing': return sparseNote(t);
      case 'web': return webNote(t);
      case 'long': return pendulumNote(t);
      case 'run': return runTick(t);
      case 'compacting': return foldNote(t);
      case 'retrying': return breathNote(t);
      case 'stalled':
        skip(t, 1);
        return t + SKIP_EVERY;
      default: return readNote(t); // a state a later version adds plays as `other`
    }
  }

  const pacer = createPacer({ step: textureStep });
  const recaller = createRecaller({ play: (when, n, kind) => call(kind === 'approval' ? 'approval' : 'question', when, n > 0) });

  // ── Gestures ──────────────────────────────────────────────────────────

  /**
   * Play a figure.
   * @param {string} kind - read, search, edit, web, enter, ok, oops, compact or retry.
   * @param {number} when
   */
  function figure(kind, when) {
    const r = root(when);
    const h = conductor.at(when);
    const g = db('gesture');
    switch (kind) {
      // Entry figures speak in their activity's section: the same register and instrument.
      case 'read': {
        const list = band('read', when);
        const i = rng.int(0, Math.max(0, list.length - 3));
        strike(ctx, gestDest, { when, midi: note(list, i), vel: g * 1.3, timbre: 'pluck', wet: 0.15 });
        strike(ctx, gestDest, { when: when + 0.15 / mp.tempo, midi: note(list, i + 2), vel: g, timbre: 'pluck', wet: 0.15 });
        break;
      }
      case 'search': {
        const list = band('search', when);
        const i = rng.int(0, Math.max(0, list.length - 4));
        for (let k = 0; k < 4; k++) strike(ctx, gestDest, { when: when + k * 0.07, midi: note(list, i + k), vel: g * (0.9 + 0.1 * k), timbre: 'pluck', wet: 0.15 });
        break;
      }
      case 'edit': {
        const list = band('edit', when);
        const i = rng.int(0, Math.max(0, list.length - 3));
        for (const [dt, a] of /** @type {[number, number][]} */ ([[0, 1], [0.16 / mp.tempo, 0.85]])) {
          strike(ctx, gestDest, { when: when + dt, midi: note(list, i), vel: g * a * 0.85, timbre: 'wood', wet: 0.2 });
          strike(ctx, gestDest, { when: when + dt + 0.006, midi: note(list, i + 2), vel: g * a * 0.6, timbre: 'wood', wet: 0.2 });
        }
        break;
      }
      case 'enter': {
        const m = nearest(r, 50);
        strike(ctx, gestDest, { when, midi: m, vel: db('enter'), timbre: 'mallet', wet: 0.35, decayScale: 1.4 });
        strike(ctx, gestDest, { when: when + 0.01, midi: m + 12, vel: db('enter', -9), timbre: 'mallet', wet: 0.35 });
        break;
      }
      case 'ok': {
        const m = nearest(r, 52);
        strike(ctx, gestDest, { when, midi: m, vel: g, timbre: 'mallet', wet: 0.4 });
        strike(ctx, gestDest, { when: when + 0.14, midi: m + 7, vel: g * 1.1, timbre: 'mallet', wet: 0.4 });
        break;
      }
      case 'oops': {
        // Ordinary work, usually fixed next: only mildly sour. A soft minor
        // second, one side felt, one side clang, short, then gone.
        const m = nearest(pcOf(r + h.chord.third), 57);
        strike(ctx, gestDest, { when, midi: m, vel: g * 0.8, timbre: 'felt', wet: 0.3, decayScale: 0.6 });
        strike(ctx, gestDest, { when: when + 0.012, midi: m + 1, vel: g * 0.6, timbre: 'clang', wet: 0.3, decayScale: 0.5 });
        break;
      }
      case 'web': {
        const list = tones(when, mp.lo + 14, mp.hi + 12);
        let t = when;
        for (let k = 0; k < 3; k++) {
          strike(ctx, gestDest, { when: t, midi: rng.pick(list), vel: g * rng.range(0.6, 0.9), timbre: 'glass', wet: 0.9 });
          t += rng.range(0.12, 0.3);
        }
        break;
      }
      case 'compact': {
        // Folding: a quick run down through the chord.
        const list = tones(when, mp.lo - 5, mp.hi + 5).reverse().slice(0, 8);
        list.forEach((m, k) => strike(ctx, gestDest, { when: when + k * 0.075, midi: m, vel: g * 0.5 * (1 - k * 0.08), timbre: 'felt', wet: 0.6 }));
        break;
      }
      case 'retry': {
        // A breath in that is cut off: a reverse swell on an open fifth.
        const m = nearest(r, 52);
        const s = hold(ctx, gestDest, { when, midis: [m, m + 7], level: db('gesture'), attack: 1.1, curve: 'exp', wave: 'triangle', lowpass: 1000, wet: 0.5 });
        s.release(when + 1.15, 0.2);
        break;
      }
      default:
        return;
    }
    shared.log({ t: when, cls: 'gesture', kind, played: true });
  }

  // ── Signals ───────────────────────────────────────────────────────────

  /**
   * The call: a question rises and hangs on the ninth; an approval strikes a
   * suspended chord twice. A recall is the same, softer.
   * @param {string} kind - question or approval.
   * @param {number} when
   * @param {boolean} soft - Whether this is a recall.
   */
  function call(kind, when, soft) {
    const base = nearest(root(when), 64);
    const v = db(soft ? 'quiet' : 'call');
    if (kind === 'question') {
      [0, 2, 7, 14].forEach((s, k) => strike(ctx, sigDest, {
        when: when + k * 0.17, midi: base + s, vel: v * (k === 3 ? 1 : 0.8), timbre: 'bell', wet: 0.45, decayScale: k === 3 ? 1.6 : 0.8,
      }));
    } else {
      for (const [dt, a] of /** @type {[number, number][]} */ ([[0, 1], [0.36, 0.85]])) {
        for (const s of [0, 5, 7]) strike(ctx, sigDest, { when: when + dt, midi: base + s, vel: v * a * 0.62, timbre: 'bell', wet: 0.45, decayScale: 1.1 });
      }
    }
    logSig(soft ? `recall:${kind}` : `waiting:${kind}`, when);
  }

  /**
   * Hang on the suspended fourth while the desk waits.
   * @param {number} when
   */
  function startHang(when) {
    const base = nearest(root(when), 64);
    const third = conductor.at(when).chord.third;
    const handle = hold(ctx, sigDest, {
      when, midis: [base + 5, base + 7], level: db('hang'), attack: 2.5, wave: 'triangle', lowpass: 1100, wet: 0.5,
      breathe: { rate: 0.11, depth: 0.5 },
    });
    hang = { handle, base, third, fadeAt: when + HANG_FOR, faded: false };
  }

  /**
   * Let go of the hang: resolved (the fourth falls to the third) or simply ended.
   * @param {number} when
   * @param {boolean} resolve
   */
  function endHang(when, resolve) {
    if (hang) {
      if (resolve && !hang.faded) {
        // The suspended fourth falls to the third: the room exhales.
        hang.handle.level(db('hang', 4), when, 0.2);
        hang.handle.glide(0, hang.base + hang.third, when + 0.05, 0.5);
        hang.handle.release(when + 1.4, 2.5);
      } else if (!hang.faded) {
        hang.handle.release(when, 1.5);
      }
      if (resolve) strike(ctx, sigDest, { when: when + 0.1, midi: hang.base + hang.third + 12, vel: db('quiet'), timbre: 'bell', wet: 0.5, decayScale: 1.2 });
      hang = null;
    }
    recaller.cancel();
  }

  /**
   * @param {number} when
   * @returns {number} The stall's note: the fifth above the root sounding at `when`.
   */
  const stallPitch = (when) => nearest(pcOf(root(when) + 7), 69);

  /**
   * The stall's skip: identical every time, because no jitter is the point.
   * @param {number} when
   * @param {number} n - How many.
   */
  function skip(when, n) {
    for (let k = 0; k < n; k++) strike(ctx, sigDest, { when: when + k * 0.3, midi: stallMidi, vel: db(n > 1 ? 'signal' : 'quiet'), timbre: 'glass', wet: 0.3, decayScale: 0.6 });
  }

  /**
   * Mark a stall: the double skip and the beating drone, or, for a stall taken
   * up from a snapshot, only the skips to come.
   * @param {number} when
   * @param {boolean} heard - Whether the stall began now (not in a snapshot).
   */
  function startStall(when, heard) {
    const r = root(when);
    stallMidi = stallPitch(when);
    drone?.release(when, 0.5);
    drone = null;
    if (heard) {
      skip(when, 2);
      drone = hold(ctx, sigDest, {
        when: when + 0.6, midis: [nearest(r, 50)], level: db('drone'), attack: 3, wave: 'triangle', beat: 0.7, lowpass: 700, wet: 0.3,
        breathe: { rate: 0.07, depth: 0.6 },
      });
      droneFadeAt = when + 0.6 + DRONE_FOR;
    }
  }

  /** @param {number} when */
  function endStall(when) {
    drone?.release(when, 2.5);
    drone = null;
    droneFadeAt = Infinity;
  }

  /**
   * @param {string} kind - One of SOUND_SIGNALS.
   * @param {number} when
   * @param {string|{strain: number}} [detail]
   */
  function signal(kind, when, detail) {
    const r = root(when);
    const base = nearest(r, 69);
    const third = conductor.at(when).chord.third;
    const v = db('signal');
    switch (kind) {
      case 'call': {
        // A turn that came to rest has its own done/failed/cancelled, which
        // says as much as a call would. A bare `waiting` is a state: whether
        // it is news is the call's to say.
        if (detail !== 'approval' && detail !== 'question') return;
        const ask = detail;
        hang?.handle.release(when, 1);
        hang = null;
        recaller.call(when, ask);
        startHang(when + 1.0);
        return;
      }
      case 'answered':
        endHang(when, true);
        logSig('answered', when);
        return;
      case 'stalled':
        startStall(when, true);
        logSig('stalled', when);
        return;
      case 'frustrated': {
        // Still working, going round in circles: clearly dissonant but not an
        // alarm. A cluster (root, minor second, tritone) that sags flat and
        // never resolves, with a light growl that deepens with strain.
        const strain = typeof detail === 'object' ? detail.strain : 3;
        const x = nearest(pcOf(r + 7), 52);
        const k = clamp(strain / 4, 0.6, 1);
        strike(ctx, sigDest, { when, midi: x + 1, vel: v * 0.45, timbre: 'clang', wet: 0.35, decayScale: 0.8 });
        strike(ctx, sigDest, { when: when + 0.01, midi: x + 6, vel: v * 0.38, timbre: 'clang', wet: 0.35, decayScale: 0.8 });
        const rub = hold(ctx, sigDest, {
          when, midis: [x, x + 1, x + 6], level: v * k * 0.5, attack: 0.1, wave: 'sawtooth', lowpass: 800, wet: 0.35,
          rough: { rate: 31, depth: 0.15 + 0.3 * k },
        });
        rub.glide(0, x - 0.4, when + 0.6, 1.2);
        rub.glide(1, x + 0.5, when + 0.7, 1.2);
        rub.glide(2, x + 5.4, when + 0.5, 1.2);
        rub.release(when + 1.5, 1.2);
        logSig('frustrated', when, { strain });
        return;
      }
      case 'done': {
        endHang(when, false);
        endStall(when);
        const v2 = v * 0.75;
        [7, third, 2, 0].forEach((s, k) => strike(ctx, sigDest, {
          when: when + k * 0.16, midi: base + s, vel: v2 * (k === 3 ? 1 : 0.8), timbre: 'bell', wet: 0.5, decayScale: k === 3 ? 1.4 : 0.7,
        }));
        strike(ctx, sigDest, { when: when + 0.48, midi: nearest(r, 45), vel: v2 * 1.1, timbre: 'mallet', wet: 0.5, decayScale: 1.6 });
        logSig('done', when);
        return;
      }
      case 'failed': {
        // The turn has stopped on an error: the most noticeable thing in the
        // soundscape after a call. Starts for home like done, takes a wrong turn onto
        // the tritone, then hits a cluster twice (flat-sixth bass under the
        // root, its minor second, the tritone), growling and sinking out of
        // tune. It never resolves, and the room clears out of its way.
        const vf = db('call', -1);
        endHang(when, false);
        endStall(when);
        [7, 6].forEach((s, k) => strike(ctx, sigDest, { when: when + k * 0.18, midi: base + s, vel: vf * 0.7, timbre: 'grit', wet: 0.4, decayScale: 0.7 }));
        const t = when + 0.42;
        const low = nearest(pcOf(r + 8), 46);
        const top = nearest(r, 62);
        for (const [hit, a] of /** @type {[number, number][]} */ ([[0, 1], [0.34, 0.8]])) {
          for (const [m, b, dt] of /** @type {[number, number, number][]} */ ([[top, 0.5, 0], [top + 1, 0.45, 0.012], [top + 6, 0.4, 0.024], [low, 0.5, 0.006]])) {
            strike(ctx, sigDest, { when: t + hit + dt, midi: m, vel: vf * a * b, timbre: 'clang', wet: 0.45, decayScale: 1.2 });
          }
        }
        const crash = hold(ctx, sigDest, {
          when: t, midis: [low, top, top + 1, top + 6], level: vf * 0.7, attack: 0.03, wave: 'sawtooth', lowpass: 1300, wet: 0.45,
          rough: { rate: 27, depth: 0.75 },
        });
        crash.glide(0, low - 2, t + 0.6, 2.2);
        crash.glide(1, top - 0.7, t + 0.8, 2);
        crash.glide(2, top + 0.4, t + 0.8, 2);
        crash.glide(3, top + 5.3, t + 0.7, 2);
        crash.release(t + 2.2, 1.8);
        logSig('failed', when);
        return;
      }
      case 'cancelled': {
        endHang(when, false);
        endStall(when);
        const q = db('quiet');
        strike(ctx, sigDest, { when, midi: base + 7, vel: q, timbre: 'felt', wet: 0.4 });
        strike(ctx, sigDest, { when: when + 0.22, midi: base + third, vel: q * 0.7, timbre: 'felt', wet: 0.4 });
        strike(ctx, sigDest, { when: when + 0.44, midi: base + 2, vel: q * 0.45, timbre: 'felt', wet: 0.4, cut: 0.15 });
        logSig('cancelled', when);
        return;
      }
      default:
    }
  }

  /** @type {import('juggler/soundscape').SoundPerformer} */
  const api = {
    setState(next, when, { prev }) {
      if (disposed) return;
      const was = state;
      state = next;
      if (was === 'stalled' && next !== 'stalled') endStall(when);
      if (was === 'waiting' && next !== 'waiting') endHang(when, false);
      if (next === 'compacting' && was !== 'compacting') figure('compact', when);
      if (next === 'retrying' && was !== 'retrying') figure('retry', when);
      if (next === 'long') pendulumI = 0;
      if (next === 'run' && was !== 'run') runI = 0;
      if (next === 'stalled' && was !== 'stalled') stallMidi = stallPitch(when);
      phraseLeft = 0;
      pacer.set(next, when);
      const toSection = TOOL_SECTIONS.includes(next);
      const lingering = when < lingerUntil;
      if (TOOL_SECTIONS.includes(was) && WORK_STATES.includes(next)) {
        // Leaving a tool for ordinary work: the section plays on for LINGER.
        lingerState = was;
        lingerUntil = when + LINGER;
      } else if (toSection && lingering && next === lingerState) {
        // The same section again within its linger carries on without restarting.
        lingerUntil = -Infinity;
      } else {
        lingerUntil = -Infinity;
        groupLeft = 0;
        // Tool sections open with their entry figure; their texture follows it.
        // A run, a fold or a retry opens with its figure too, and a stall with
        // its signal, so their texture waits a few seconds.
        const delay = toSection ? rng.range(0.5, 0.8) : rng.range(0.08, 0.35);
        if (next === 'long') pacer.resume(when);
        else if (next === 'stalled') pacer.resume(when + SKIP_EVERY);
        else if (next === 'run' || next === 'compacting' || next === 'retrying') pacer.resume(when + 2.5 + delay);
        else pacer.resume(when + delay);
      }
      shared.log({ t: when, cls: 'state', kind: `${prev ?? was} → ${next}`, played: true });
    },

    gesture(kind, when, detail) {
      if (disposed) return;
      if (kind === 'start:run') figure('enter', when);
      else if (kind === 'start:other') figure('read', when); // `other` plays as its nearest, `read`
      else if (kind.startsWith('start:')) figure(kind.slice(6), when);
      else if (kind === 'end:run') figure(detail?.ok ? 'ok' : 'oops', when);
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
      endHang(when, false);
      endStall(when);
      if (state === 'stalled') startStall(when, false);
      pendulumI = state === 'long' ? 1 : 0;
      runI = 0;
      lingerUntil = -Infinity;
      pacer.set(state, when);
      pacer.resume(state === 'stalled' ? when + SKIP_EVERY : when + 0.1);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      hang?.handle.stop();
      drone?.stop();
      hang = null;
      drone = null;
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
      if (hang && !hang.faded && hang.fadeAt <= until) {
        hang.handle.release(hang.fadeAt, 3);
        hang.faded = true;
      }
      recaller.tick(until);
      if (drone && droneFadeAt <= until) {
        drone.release(droneFadeAt, 3);
        drone = null;
      }
      pacer.tick(until);
    },
  };
}
