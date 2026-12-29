//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import Soundscape from 'juggler/soundscape';
import {
  dbToGain, routeInto, makeRoom, strike, tone, LEVELS, createPacer, createRecaller, relation, scaleNotes, SCALES,
} from 'juggler/soundscape-kit';

/**
 * Quiet: almost nothing. No bed and no recordings; while a desk's agent
 * works it makes one very soft woodblock tick at its own pitch every six to
 * eight seconds (the liveness rule, and nothing more), and each moment that
 * matters gets a clear cue on the signal bus: two bell notes for a question,
 * a knock-knock for an approval, a resolved third for a finished turn, a
 * clanging fall for a failed one.
 *
 * Its texture and gestures sit at colour level, well under the other
 * soundscapes' work sound; its signals are as loud as theirs.
 * @module extensions/juggler-core/sounds/quiet-soundscape
 */

/** @typedef {import('juggler/soundscape-kit').Dest} Dest */
/** @typedef {import('juggler/soundscape-kit').Timbre} Timbre */
/** @typedef {import('juggler/soundscape').SoundRng} SoundRng */

/**
 * How far each bus's voices sit above the kit's level for their class, in dB.
 * The ticks are left at colour level, by design; the signals are lifted so
 * the signal bus's measured peak (the conformance suite's note) sits with the
 * other soundscapes'. Each cue is two notes ringing over each other, so they
 * need less lift than one voice would.
 */
const LIFT = Object.freeze({ texture: 0, gesture: 0, signal: 5 });

/** One voice's peak level before the room, in dB. */
const DB = Object.freeze({
  tick: LEVELS.colour + LIFT.texture,
  gesture: LEVELS.colour + LIFT.gesture,
  call: LEVELS.call + LIFT.signal,
  signal: LEVELS.signal + LIFT.signal,
  quiet: LEVELS.quiet + LIFT.signal,
});

/** @typedef {keyof typeof DB} LevelClass */

/** A woodblock: short and hollow. */
const WOODBLOCK = /** @type {Timbre} */ ({ attack: 0.005, decay: 0.2, partials: [[1, 1, 1], [3.98, 0.3, 0.15], [2.01, 0.1, 0.4]] });
/** The woodblock muffled: its upper partials gone, its ring shorter. */
const DULL = /** @type {Timbre} */ ({ attack: 0.008, decay: 0.16, partials: [[1, 1, 1], [2.01, 0.08, 0.4]] });

/**
 * Each sound's timbre, and the gain that makes the `gain` it is given its
 * peak (measured at 48 kHz, across the notes it plays).
 * @type {Readonly<Record<'tick'|'dull'|'bell'|'knock'|'felt'|'short'|'clang'|'low', { timbre: Timbre|import('juggler/soundscape-kit').TimbreName, norm: number, decayScale?: number }>>}
 */
const SOUNDS = Object.freeze({
  tick: { timbre: WOODBLOCK, norm: 0.8 },
  dull: { timbre: DULL, norm: 0.95 },
  bell: { timbre: 'bell', norm: 0.85 },
  knock: { timbre: 'mallet', norm: 0.87, decayScale: 0.7 },
  felt: { timbre: 'felt', norm: 0.89 },
  short: { timbre: 'felt', norm: 0.93, decayScale: 0.25 },
  clang: { timbre: 'clang', norm: 0.52 },
  low: { timbre: 'wood', norm: 0.84, decayScale: 0.6 },
});

/** @typedef {keyof typeof SOUNDS} SoundName */

/** The gain that makes the stall's held note (a soft triangle) peak at the `gain` it is given. */
const TONE_NORM = 0.96;

/** The question: E5 rising a fourth to A5, left open. */
const QUESTION_MIDIS = Object.freeze([76, 81]);
/** The approval: D5, knocked twice. */
const APPROVAL_MIDI = 74;
/** A finished turn: D5 rising to F♯5. */
const DONE_MIDIS = Object.freeze([74, 78]);
/** A failed turn: G4 falling to F♯4. */
const FAILED_MIDIS = Object.freeze([67, 66]);
/** A cancelled turn: D3. */
const CANCELLED_MIDI = 50;
/** Frustration: A3, three times. */
const FRUSTRATED_MIDI = 57;

/** The range a desk's pitch is picked from: A3 to A5, two octaves of D major pentatonic. */
const PITCH_LO = 57;
const PITCH_HI = 81;
/** The highest a sub-thread's pitch may go: A6, inside the kit's band. */
const PITCH_TOP = 93;

/** Seconds between a working desk's ticks, idle and busy. */
const TICK_SLOW = 7.4;
const TICK_QUICK = 5.9;
/** Seconds between a stalled desk's dulled ticks (inside the kit's `STALLED_GAP`). */
const STALLED_EVERY = 12;
/** Seconds from a stall to its first dulled tick: after the stall's held note. */
const STALLED_FIRST = 6;
/** Strain a desk must fall back under before frustration may sound again. */
const STRAIN_REARM = 1;

/**
 * @param {number} x
 * @param {number} lo
 * @param {number} hi
 * @returns {number} `x` within [lo, hi].
 */
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/**
 * A desk's pitch, from its seed alone: a note of D major pentatonic in
 * [A3, A5]. A sub-thread takes its parent's an octave up per level, folded
 * back down while it would pass A6.
 * @param {(seed: string) => SoundRng} rngOf - Seeded randomness.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions|{ parentSeed?: string, depth?: number }} options - Its relations.
 * @returns {{ pitch: number }} The persona: its pitch, as a MIDI note.
 */
export function quietPersona(rngOf, seed, options) {
  const rel = relation(seed, options);
  let pitch = rngOf(`quiet:${rel.material}`).pick(scaleNotes(SCALES.pentatonic, PITCH_LO, PITCH_HI)) + 12 * rel.octaves;
  while (pitch > PITCH_TOP) pitch -= 12;
  return { pitch };
}

/**
 * Create one room's ensemble: no bed, only the desks.
 * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers.
 * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble.
 */
function createQuietEnsemble(host) {
  const { ctx } = host;
  // A small, soft room for the cues alone; the ticks are dry.
  const room = makeRoom(ctx, { size: 1, decay: 0.3, damping: 0.6, rng: host.rng('quiet:room') });
  /** @type {Set<{ api: import('juggler/soundscape').SoundPerformer, tick: (until: number) => void }>} */
  const performers = new Set();
  let disposed = false;
  return {
    createPerformer(seed, options) {
      const perf = createPerformer(host, room, seed, options, () => { performers.delete(perf); });
      performers.add(perf);
      return perf.api;
    },
    advance(until) {
      if (disposed) return;
      for (const p of performers) p.tick(until);
    },
    roomChanged() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const p of [...performers]) p.api.dispose();
    },
  };
}

/**
 * One desk: its tick while it works, and its cues.
 * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers.
 * @param {AudioBuffer} room - The cues' room.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its buses and relations.
 * @param {() => void} onDispose - Called once when it is disposed.
 * @returns {{ api: import('juggler/soundscape').SoundPerformer, tick: (until: number) => void }} The performer.
 */
function createPerformer(host, room, seed, options, onDispose) {
  const { ctx } = host;
  const { buses } = options;
  const { pitch } = quietPersona(host.rng, seed, options);
  const rng = host.rng(`quiet:perform:${seed}`);
  const cue = routeInto(buses.signal, room);

  let state = 'idle';
  let busy = 0;
  /** Whether the next `frustrated` may sound: once per crossing of the threshold. */
  let armed = true;
  let disposed = false;

  /**
   * @param {LevelClass} cls
   * @param {number} [extra]
   * @returns {number} Linear peak level for a voice of that class.
   */
  const db = (cls, extra = 0) => dbToGain(DB[cls] + extra);

  /**
   * One struck note, peaking at `gain`.
   * @param {Dest} dest
   * @param {SoundName} name
   * @param {number} when
   * @param {number} gain
   * @param {number} midi
   * @returns {number} When it has rung out.
   */
  function note(dest, name, when, gain, midi) {
    const s = SOUNDS[name];
    return strike(ctx, dest, { when, vel: gain * s.norm, midi, timbre: s.timbre, decayScale: s.decayScale, wet: 0.35 });
  }

  /**
   * One mark of work: the tick, or while stalled the dulled tick.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function step(t) {
    if (state === 'stalled') {
      note(buses.texture, 'dull', t, db('tick', -3), pitch);
      return t + STALLED_EVERY;
    }
    note(buses.texture, 'tick', t, db('tick') * (0.92 + 0.08 * rng.next()), pitch);
    return t + (TICK_SLOW + (TICK_QUICK - TICK_SLOW) * busy) * (1 + 0.05 * (2 * rng.next() - 1));
  }

  const pacer = createPacer({ step });

  /**
   * The call: two bell notes rising a fourth for a question, a knock-knock
   * for an approval. A recall is the same, softer each time.
   * @param {'question'|'approval'} kind
   * @param {number} when
   * @param {number} n - 0 for the call, then each recall.
   */
  function call(kind, when, n) {
    const g = n === 0 ? db('call') : db('quiet', -2 * (n - 1));
    if (kind === 'question') {
      note(cue, 'bell', when, g * 0.85, QUESTION_MIDIS[0] ?? 76);
      note(cue, 'bell', when + 0.3, g, QUESTION_MIDIS[1] ?? 81);
    } else {
      note(cue, 'knock', when, g, APPROVAL_MIDI);
      note(cue, 'knock', when + 0.2, g * 0.9, APPROVAL_MIDI);
    }
    host.log({ t: when, cls: 'signal', kind: n ? `recall:${kind}` : `waiting:${kind}`, played: true });
  }

  const recaller = createRecaller({ play: (when, n, kind) => call(kind === 'approval' ? 'approval' : 'question', when, n) });

  /**
   * @param {string} kind
   * @param {number} when
   * @param {import('juggler/soundscape').GestureDetail} [detail]
   */
  function gesture(kind, when, detail) {
    if (kind === 'end:run' && detail && !detail.ok) note(buses.gesture, 'dull', when, db('gesture'), pitch - 12);
    else if (kind.startsWith('start:') || kind === 'end:run') note(buses.gesture, 'tick', when, db('gesture'), pitch);
    else return;
    host.log({ t: when, cls: 'gesture', kind, played: true });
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
        note(cue, 'felt', when, db('quiet'), pitch);
        break;
      case 'stalled':
        tone(ctx, cue, { when, gain: db('signal', -3) * TONE_NORM, midi: pitch - 12, attack: 0.08, duration: 2.2, release: 0.8, wave: 'triangle', lowpass: 900, wet: 0.35 });
        break;
      case 'frustrated':
        // The model repeats it while strain stays high; once is enough here.
        if (!armed) return;
        armed = false;
        for (let k = 0; k < 3; k++) note(cue, 'low', when + k * 0.14, db('signal', -2 - k), FRUSTRATED_MIDI);
        break;
      case 'done':
        recaller.cancel();
        note(cue, 'felt', when, db('signal', -3), DONE_MIDIS[0] ?? 74);
        note(cue, 'felt', when + 0.18, db('signal', -2), DONE_MIDIS[1] ?? 78);
        break;
      case 'failed':
        recaller.cancel();
        note(cue, 'clang', when, db('signal'), FAILED_MIDIS[0] ?? 67);
        note(cue, 'clang', when + 0.26, db('signal', -1), FAILED_MIDIS[1] ?? 66);
        break;
      case 'cancelled':
        recaller.cancel();
        note(cue, 'short', when, db('quiet'), CANCELLED_MIDI);
        break;
      default:
        return;
    }
    host.log({ t: when, cls: 'signal', kind, played: true });
  }

  /** @type {import('juggler/soundscape').SoundPerformer} */
  const api = {
    setState(next, when, { prev }) {
      if (disposed) return;
      const was = state;
      state = next;
      if (was === 'waiting' && next !== 'waiting') recaller.cancel();
      // The ticks keep their own pace across states; a stall waits out its
      // held note, and leaving one picks the pace up again at once.
      pacer.set(next, when);
      if (next === 'stalled' && was !== 'stalled') pacer.resume(when + STALLED_FIRST);
      else if (was === 'stalled' && next !== 'stalled') pacer.resume(when + rng.range(0.15, 0.4));
      host.log({ t: when, cls: 'state', kind: `${prev ?? was} → ${next}`, played: true });
    },

    gesture(kind, when, detail) {
      if (!disposed) gesture(kind, when, detail);
    },

    signal(kind, when, detail) {
      if (!disposed) signal(kind, when, detail);
    },

    setLevels(busyness, strain) {
      busy = clamp(busyness, 0, 1);
      if (strain < STRAIN_REARM) armed = true;
    },

    restore(snap, when) {
      if (disposed) return;
      state = snap.state;
      busy = clamp(snap.busyness, 0, 1);
      armed = snap.strain < STRAIN_REARM;
      recaller.cancel();
      pacer.set(state, when);
      // Desks restored together tick out of step.
      pacer.resume(when + (state === 'stalled' ? STALLED_FIRST : rng.range(0.1, 4)));
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      recaller.cancel();
      pacer.stop();
      cue.dispose();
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

/**
 * Quiet: a faint tick while agents work, and a clear cue for every moment
 * that matters.
 */
export default class QuietSoundscape extends Soundscape {
  static MANIFEST = {
    id: 'quiet',
    name: 'Quiet',
    version: '1.0.0',
    // Its work sound is sparse; its alerts are not quieter than any other's.
    description: 'Sparse: only a faint pulse while agents work, with alerts at full strength.',
    author: 'Juggler Team',
    gestures: ['start:*', 'end:run'],
  };

  /**
   * @param {import('juggler/soundscape').SoundscapeHost} host - The room's context and helpers
   * @returns {import('juggler/soundscape').SoundEnsemble} The ensemble
   */
  createEnsemble(host) {
    return createQuietEnsemble(host);
  }
}
