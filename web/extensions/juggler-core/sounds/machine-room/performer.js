//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import {
  dbToGain, routeInto, gain, LEVELS, createPacer, createRecaller, deskRegister, relation, scaleNotes, SCALES,
} from 'juggler/soundscape-kit';
import * as v from './voices.js';

/**
 * One Machine room desk: a computer with its own front panel, tape drive,
 * relays and teleprinter. Thinking bleeps the panel's pattern, writing types
 * on the teleprinter, and each tool is a peripheral at work (a tape drive, a
 * disk pack, an acoustic coupler, a card punch, a relay cascade). Signals come
 * from the operator's console: the terminal bell for a question, the
 * attention chime for an approval, the line printer for a finished turn, the
 * error buzzer for a failed one.
 *
 * Every running state recurs through the kit's pacer (the liveness rule);
 * nothing is held for the state. A figure begun by the pacer starts all its
 * sounds within a second; a longer one (the tape drive, the rewind) is split
 * into steps. The call sounds only on the `call` signal and is repeated by
 * the kit's recaller, then the wait is quiet. A state taken up from a
 * snapshot (`restore`) starts no entry: its texture just resumes.
 * @module extensions/juggler-core/sounds/machine-room/performer
 */

/**
 * How far each bus's voices sit above the kit's level for their class, in dB.
 * The kit's levels name one voice's peak; Orrery's chords, overlapping notes
 * and long hall reach further, and these bring the Machine room's measured
 * bus peaks (the conformance suite's notes) level with Orrery's.
 */
const LIFT = Object.freeze({ texture: 6.5, gesture: 5.5, signal: 7.5 });

/**
 * One voice's peak level before the room, in dB: the kit's shared levels, and
 * the Machine room's own voices placed among them. The bleeps and the coupler
 * stay at colour level, under the mechanical work.
 */
const DB = Object.freeze({
  ...LEVELS,
  bleep: LEVELS.colour - 1 + LIFT.texture,
  relay: LEVELS.colour + LIFT.texture,
  clack: LEVELS.texture - 2 + LIFT.texture,
  carriage: LEVELS.texture - 1 + LIFT.texture,
  whir: LEVELS.colour - 2 + LIFT.texture,
  brake: LEVELS.colour - 1 + LIFT.texture,
  seek: LEVELS.texture - 3 + LIFT.texture,
  coupler: LEVELS.colour - 3 + LIFT.texture,
  punch: LEVELS.texture - 2 + LIFT.texture,
  feed: LEVELS.colour - 3 + LIFT.texture,
  flap: LEVELS.colour + LIFT.texture,
  reseek: LEVELS.texture - 2 + LIFT.texture,
  gesture: LEVELS.gesture + LIFT.gesture,
  enter: LEVELS.enter + LIFT.gesture,
  call: LEVELS.call + LIFT.signal,
  signal: LEVELS.signal + LIFT.signal,
  quiet: LEVELS.quiet + LIFT.signal,
});

/** @typedef {keyof typeof DB} LevelClass */

/** Seconds between a stalled desk's relay clicks (inside the kit's `STALLED_GAP`). */
const RELAY_EVERY = 12;

/** Relay characters: the band a desk's relays click in. */
const RELAYS = Object.freeze([
  { hz: 3200, q: 4 }, // a small telephone relay: bright and light
  { hz: 2300, q: 3 }, // a general-purpose relay
  { hz: 1500, q: 2.2 }, // a big contactor: duller
]);

/** The terminal bell: D6. */
const BELL_MIDI = 86;
/** The operator's attention chime: D5, F♯5, A5, climbing. */
const CHIME_MIDIS = Object.freeze([74, 78, 81]);
/** The error buzzer: D3. */
const BUZZER_MIDI = 50;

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
 * A desk's computer, from its seed alone. A sub-thread is a smaller machine
 * on its parent's console: the parent's pattern, relays and teleprinter, an
 * octave up and a little quicker.
 * @typedef {object} ComputerPersona
 * @property {number[]} pattern - The front panel's bleep pattern (MIDI notes, in the key), a short cycle.
 * @property {number} motor - The tape drive's motor note (MIDI, in the key).
 * @property {import('./voices.js').Relay} relay - Its relays.
 * @property {number} rhythm - Seconds between the teleprinter's characters.
 * @property {number} platen - The teleprinter's body, in Hz.
 * @property {number} carrier - The coupler's carrier note (MIDI, in the key).
 */

/**
 * @param {(seed: string) => import('juggler/soundscape').SoundRng} rngOf - Seeded randomness.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its relations.
 * @returns {ComputerPersona} The persona.
 */
function computerPersona(rngOf, seed, options) {
  const rel = relation(seed, options);
  const r = rngOf(`machine-room:${rel.material}`);
  const up = 12 * rel.octaves;
  const register = deskRegister(r, { lo: 62, hi: 69, count: 6, octaves: rel.octaves });
  const length = r.int(4, 6);
  /** @type {number[]} */
  const pattern = [];
  let last = -1;
  for (let k = 0; k < length; k++) {
    let i = r.int(0, register.length - 1);
    if (i === last) i = (i + 1 + r.int(0, register.length - 2)) % register.length;
    pattern.push(register[i] ?? 69);
    last = i;
  }
  const relay = r.pick(RELAYS);
  return {
    pattern,
    motor: r.pick(scaleNotes(SCALES.pentatonic, 55, 64)) + up,
    relay: { hz: relay.hz, q: relay.q, ring: r.pick(scaleNotes(SCALES.pentatonic, 81, 88)) },
    rhythm: r.range(0.085, 0.11) * 0.9 ** rel.depth,
    platen: r.pick([300, 340, 380, 420]) * 1.15 ** rel.octaves,
    carrier: r.pick(scaleNotes(SCALES.pentatonic, 78, 83)) + up,
  };
}

/**
 * @typedef {object} MachineRoomPerformer
 * @property {import('juggler/soundscape').SoundPerformer} api - What the room calls.
 * @property {(until: number) => void} tick - Schedule texture and recalls up to `until`.
 */

/**
 * One desk's computer.
 * @param {import('./ensemble.js').MachineRoomShared} shared - What the desks share.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its buses and relations.
 * @param {() => void} onDispose - Called once when it is disposed.
 * @returns {MachineRoomPerformer} The performer.
 */
export function createPerformer(shared, seed, options, onDispose) {
  const { ctx } = shared;
  const { buses } = options;
  const cp = computerPersona(shared.rng, seed, options);
  const rng = shared.rng(`machine-room:perform:${seed}`);

  // Texture rings in a room of its own so its tail ducks with it; gestures
  // and signals, which the room never ducks, share one that feeds the signal bus.
  const tex = routeInto(buses.texture, shared.room);
  const cue = routeInto(buses.signal, shared.room);
  const gestDry = gain(ctx);
  gestDry.connect(buses.gesture);
  /** @type {import('juggler/soundscape-kit').Dest} */
  const gest = { dry: gestDry, wet: cue.wet };
  const nodes = [...tex.nodes, ...cue.nodes, gestDry];

  let state = 'idle';
  let busy = 0.3;
  /** Where the front panel's pattern has got to. */
  let note = 0;
  /** Which step of a figure split into steps comes next (0 at a state's start). */
  let phase = 0;
  /** Words until the teleprinter's next carriage return; card punch bursts until the next card. */
  let left = 0;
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
  /** @returns {number} How far apart texture spreads for the crowd. */
  const spread = () => 1 / Math.sqrt(shared.density());
  /** @returns {number} The pattern's next note. */
  const nextNote = () => cp.pattern[note++ % cp.pattern.length] ?? 69;

  // ── Texture: one mark per step; the pacer calls a step only while the
  // desk's loop runs, soon enough to keep the liveness rule. ──────────────

  /**
   * Thinking: the front panel bleeps its pattern, sparse and soft, quicker
   * when busy.
   * @param {number} t
   * @returns {number} When the next bleep is due.
   */
  function panel(t) {
    v.bleep(ctx, tex, { when: t, gain: db('bleep') * jitter(1, 0.1), midi: nextNote() });
    if (rng.chance(0.3)) v.bleep(ctx, tex, { when: t + 0.16, gain: db('bleep', -2), midi: nextNote() });
    return t + lerp(1.9, 0.8, busy) * spread() * jitter(1, 0.15);
  }

  /**
   * Preparing: relays clicking in, and sometimes dropping out again.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function relays(t) {
    v.relay(ctx, tex, { when: t, gain: db('relay') * jitter(1, 0.1), relay: cp.relay });
    if (rng.chance(0.5)) v.relay(ctx, tex, { when: t + rng.range(0.08, 0.2), gain: db('relay', -4), relay: cp.relay });
    return t + lerp(1.6, 0.8, busy) * spread() * jitter(1, 0.2);
  }

  /**
   * Writing: the teleprinter types a word, and returns its carriage now and then.
   * @param {number} t
   * @returns {number} When the next word is due.
   */
  function teleprinter(t) {
    if (left <= 0 && phase > 0) {
      v.carriageReturn(ctx, tex, { when: t, gain: db('carriage'), body: cp.platen });
      left = rng.int(5, 10);
      return t + 0.75;
    }
    if (phase === 0) left = rng.int(3, 9);
    phase = 1;
    const chars = rng.int(2, 7);
    const rhythm = cp.rhythm * lerp(1.1, 0.9, busy);
    shared.teleprinter(tex, { when: t, gain: db('clack') * lerp(0.8, 1, busy), duration: chars * rhythm + 0.05, chars, rhythm, body: cp.platen, rng });
    left--;
    return t + chars * rhythm + lerp(1, 0.2, busy) * spread() * jitter(1, 0.3);
  }

  /**
   * Reading: a tape drive's reel whirs up while its head chatters, then brakes.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function tape(t) {
    if (phase % 2 === 0) {
      phase++;
      shared.tapeDrive(tex, { when: t, gain: db('whir'), duration: 1.15, motor: cp.motor, rng });
      return t + 1.05;
    }
    phase++;
    v.brake(ctx, tex, { when: t, gain: db('brake') });
    return t + rng.range(1.3, 2.6) * spread();
  }

  /**
   * Searching: the disk pack's heads seek in bursts.
   * @param {number} t
   * @returns {number} When the next burst is due.
   */
  function seeks(t) {
    shared.diskSeek(tex, { when: t, gain: db('seek'), duration: 0.4, n: rng.int(3, 7), rng });
    if (rng.chance(0.5)) shared.diskSeek(tex, { when: t + rng.range(0.4, 0.55), gain: db('seek', -2), duration: 0.35, n: rng.int(2, 5), rng });
    return t + rng.range(0.9, 2) * spread();
  }

  /**
   * Web: the acoustic coupler's handshake, then its carrier blipping now and then.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function coupler(t) {
    if (phase === 0) {
      phase = 1;
      v.chirp(ctx, tex, { when: t, gain: db('coupler'), from: cp.carrier - 5, to: cp.carrier, length: rng.range(0.35, 0.5) });
      return t + rng.range(1.4, 2);
    }
    const n = rng.int(1, 3);
    for (let k = 0; k < n; k++) v.carrierBlip(ctx, tex, { when: t + k * 0.17, gain: db('coupler', -1 - k), midi: k % 2 ? cp.carrier - 3 : cp.carrier });
    return t + rng.range(2.2, 3.6) * spread();
  }

  /**
   * Editing: the card punch, in bursts, a new card fed in between them.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function cardPunch(t) {
    if (phase > 0 && left <= 0) {
      v.cardFeed(ctx, tex, { when: t, gain: db('feed') });
      left = rng.int(2, 4);
      return t + rng.range(0.5, 0.8);
    }
    if (phase === 0) left = rng.int(2, 4);
    phase = 1;
    const n = rng.int(3, 7);
    const gap = rng.range(0.095, 0.115);
    for (let k = 0; k < n; k++) v.punch(ctx, tex, { when: t + k * gap, gain: db('punch') * jitter(1, 0.08) * (k % 2 ? 0.85 : 1), body: cp.platen * 0.8 });
    left--;
    return t + n * gap + rng.range(0.8, 1.8) * spread();
  }

  /**
   * Run: a relay cascade, and the bleeps running quicker over it.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function cascade(t) {
    const n = rng.int(3, 5);
    for (let k = 0; k < n; k++) v.relay(ctx, tex, { when: t + k * rng.range(0.045, 0.07), gain: db('relay', -1.5 * k), relay: cp.relay });
    let at = t + 0.22;
    for (const gap of [0.13, 0.11, 0.09]) {
      v.bleep(ctx, tex, { when: at, gain: db('bleep', -1), midi: nextNote(), wave: 'square', length: 0.05 });
      at += gap;
    }
    return t + rng.range(1, 1.5) * spread();
  }

  /**
   * Long run: relay clicks every few seconds, and now and then a bleep.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function standby(t) {
    v.relay(ctx, tex, { when: t, gain: db('relay', -1), relay: cp.relay });
    if (rng.chance(0.4)) v.bleep(ctx, tex, { when: t + 0.3, gain: db('bleep', -2), midi: nextNote() });
    return t + rng.range(2.4, 3.6);
  }

  /**
   * Compacting: the tape rewinds, falling, and its tail flaps on the reel.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function rewind(t) {
    if (phase % 2 === 0) {
      phase++;
      v.whir(ctx, tex, { when: t, gain: db('whir'), from: cp.motor + 12, to: cp.motor - 5, glide: 1.6, length: 1.5, release: 0.3 });
      return t + 1.7;
    }
    phase++;
    v.flap(ctx, tex, { when: t, gain: db('flap'), n: rng.int(5, 7) });
    return t + rng.range(2.6, 3.6);
  }

  /**
   * Retrying: a head re-seeking, click… pause… click.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function reseek(t) {
    v.seek(ctx, tex, { when: t, gain: db('reseek'), n: rng.int(1, 2), rng });
    v.seek(ctx, tex, { when: t + 0.75, gain: db('reseek', -1), n: rng.int(1, 2), rng });
    return t + rng.range(2.4, 3.2);
  }

  /**
   * One step of the current state's texture.
   * @param {number} t
   * @returns {number} When the next step is due.
   */
  function textureStep(t) {
    switch (state) {
      case 'thinking': return panel(t);
      case 'preparing': return relays(t);
      case 'writing': return teleprinter(t);
      case 'search': return seeks(t);
      case 'web': return coupler(t);
      case 'edit': return cardPunch(t);
      case 'run': return cascade(t);
      case 'long': return standby(t);
      case 'compacting': return rewind(t);
      case 'retrying': return reseek(t);
      case 'stalled':
        v.relay(ctx, tex, { when: t, gain: db('relay', -2), relay: cp.relay });
        return t + RELAY_EVERY;
      default: return tape(t); // read, other, and a state a later version adds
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
        v.relay(ctx, gest, { when, gain: g * 0.6, relay: cp.relay });
        v.whir(ctx, gest, { when, gain: g * 0.8, from: cp.motor - 12, to: cp.motor, glide: 0.4, length: 0.5, release: 0.3 });
        break;
      case 'start:search':
        v.seek(ctx, gest, { when, gain: g * 0.9, n: rng.int(4, 6), rng });
        break;
      case 'start:web':
        v.chirp(ctx, gest, { when, gain: g * 0.6, from: cp.carrier - 5, to: cp.carrier, length: 0.15 });
        break;
      case 'start:edit':
        v.punch(ctx, gest, { when, gain: g, body: cp.platen * 0.8 });
        break;
      case 'start:run':
        v.relay(ctx, gest, { when, gain: db('enter', -4.5), relay: cp.relay, heavy: true });
        break;
      case 'end:run':
        if (detail?.ok) v.rip(ctx, gest, { when, gain: g, rng });
        else v.buzzer(ctx, gest, { when, gain: g, midi: BUZZER_MIDI, length: 0.22 });
        break;
      default:
        return;
    }
    shared.log({ t: when, cls: 'gesture', kind, played: true });
  }

  // ── Signals ───────────────────────────────────────────────────────────

  /**
   * The call: the terminal bell for a question, the console's attention
   * chime for an approval. A recall is the same, softer each time.
   * @param {'question'|'approval'} kind
   * @param {number} when
   * @param {number} n - 0 for the call, then each recall.
   */
  function call(kind, when, n) {
    const g = n === 0 ? db('call') : db('quiet', -2 * (n - 1));
    if (kind === 'question') shared.terminalBell(cue, { when, gain: g, midi: BELL_MIDI });
    else v.consoleChime(ctx, cue, { when, gain: g, midis: [...CHIME_MIDIS] });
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
        v.clack(ctx, cue, { when, gain: db('quiet'), body: cp.platen });
        v.carriageReturn(ctx, cue, { when: when + 0.22, gain: db('quiet'), body: cp.platen });
        break;
      case 'stalled':
        v.frozen(ctx, cue, { when, gain: db('signal', -3), midi: cp.pattern[note % cp.pattern.length] ?? 69 });
        break;
      case 'frustrated': {
        const strain = typeof detail === 'object' ? detail.strain : 3;
        v.thrash(ctx, cue, { when, gain: db('signal', -3), strain, rng });
        break;
      }
      case 'done':
        recaller.cancel();
        v.printer(ctx, cue, { when, gain: db('signal', -2), rng });
        break;
      case 'failed':
        recaller.cancel();
        // After a call, the most noticeable thing here, as in Orrery.
        v.buzzer(ctx, cue, { when, gain: db('call', -1), midi: BUZZER_MIDI, length: 0.45 });
        v.relay(ctx, cue, { when: when + 0.6, gain: db('quiet'), relay: cp.relay, heavy: true });
        break;
      case 'cancelled':
        recaller.cancel();
        v.relay(ctx, cue, { when, gain: db('quiet'), relay: cp.relay, heavy: true });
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
        left = 0;
        if (next === 'long') v.whir(ctx, tex, { when, gain: db('whir'), from: cp.motor + 12, to: cp.motor - 7, glide: 2.6, length: 2.4, release: 1 });
        // A stall marks itself with its signal, and a long run with its tape
        // on fast-forward, so their texture waits for them.
        if (next === 'stalled') pacer.resume(when + RELAY_EVERY);
        else if (next === 'long') pacer.resume(when + 3.4);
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
      // Mid-state: the coupler's handshake is long over.
      phase = state === 'web' ? 1 : 0;
      left = 0;
      recaller.cancel();
      pacer.set(state, when);
      pacer.resume(state === 'stalled' ? when + RELAY_EVERY : when + 0.1);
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
