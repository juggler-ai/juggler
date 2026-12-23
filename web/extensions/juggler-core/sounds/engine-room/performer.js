//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import {
  dbToGain, routeInto, gain, LEVELS, createPacer, createRecaller, deskRegister, relation, scaleNotes, SCALES,
} from 'juggler/soundscape-kit';
import * as v from './voices.js';

/**
 * One Engine room desk: a machine on the deck, a pump with its own cycle,
 * pipework that rings at its own pitch, and its own valves. Thinking ticks the
 * pump's valve, writing works its piston, and each tool is a job on the deck
 * (a ratchet, a winch, the radio room, a wrench, a steam valve). Signals come
 * from the bridge: sonar for a question, the engine-order telegraph for an
 * approval, the ship's bell for a finished turn, the horn for a failed one.
 *
 * Every running state recurs through the kit's pacer (the liveness rule);
 * nothing is held for the state. The call sounds only on the `call` signal and
 * is repeated by the kit's recaller, then the wait is quiet. A state taken up
 * from a snapshot (`restore`) starts no entry: its texture just resumes.
 * @module extensions/juggler-core/sounds/engine-room/performer
 */

/**
 * How far each bus's voices sit above the kit's level for their class, in dB.
 * The kit's levels name one voice's peak; Orrery's chords, overlapping notes
 * and long hall reach further, and these bring Engine room's measured bus peaks
 * (the conformance suite's notes) level with Orrery's.
 */
const LIFT = Object.freeze({ texture: 4, gesture: 5.5, signal: 6 });

/**
 * One voice's peak level before the room, in dB: the kit's shared levels, and
 * the Engine room's own voices placed among them.
 */
const DB = Object.freeze({
  ...LEVELS,
  tick: LEVELS.colour - 1 + LIFT.texture,
  chuff: LEVELS.texture - 1 + LIFT.texture,
  ratchet: LEVELS.texture - 2 + LIFT.texture,
  winch: LEVELS.texture - 3 + LIFT.texture,
  radio: LEVELS.colour + LIFT.texture,
  clank: LEVELS.texture - 2 + LIFT.texture,
  piston: LEVELS.texture - 1 + LIFT.texture,
  steam: LEVELS.colour - 4 + LIFT.texture,
  thump: LEVELS.texture + LIFT.texture,
  press: LEVELS.colour + 1 + LIFT.texture,
  crank: LEVELS.colour + LIFT.texture,
  whine: LEVELS.colour + LIFT.texture,
  swell: LEVELS.colour - 2 + LIFT.texture,
  knock: LEVELS.quiet + LIFT.texture,
  gesture: LEVELS.gesture + LIFT.gesture,
  enter: LEVELS.enter + LIFT.gesture,
  call: LEVELS.call + LIFT.signal,
  signal: LEVELS.signal + LIFT.signal,
  quiet: LEVELS.quiet + LIFT.signal,
});

/** @typedef {keyof typeof DB} LevelClass */

/** Seconds between a stalled pump's knocks (inside the kit's `STALLED_GAP`). */
const KNOCK_EVERY = 12;

/** Valve characters: the band a desk's valve ticks in. */
const VALVES = Object.freeze([
  { hz: 2100, q: 5 }, // brass: a bright, narrow tick
  { hz: 1200, q: 3 }, // iron: duller
  { hz: 750, q: 1.6 }, // rubber-seated: soft
]);

/** The sonar's note: A5, 880 Hz. */
const SONAR_MIDI = 81;
/** The telegraph's bell: B5. */
const TELEGRAPH_MIDI = 83;
/** The ship's bell: D5. */
const BELL_MIDI = 74;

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
 * A desk's machine, from its seed alone. A sub-thread is a smaller pump on
 * its parent's pipe: the parent's cycle, valve and pipework, faster and higher.
 * @typedef {object} MachinePersona
 * @property {number} cycle - Seconds per pump cycle.
 * @property {number[]} pipe - Its pipework's notes (MIDI, in the key), lowest first: `pipe[0]` is its resonance.
 * @property {{ hz: number, q: number }} valve - Its valve's band.
 * @property {number} whistle - The radio's carrier (MIDI).
 */

/**
 * @param {(seed: string) => import('juggler/soundscape').SoundRng} rngOf - Seeded randomness.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its relations.
 * @returns {MachinePersona} The persona.
 */
function machinePersona(rngOf, seed, options) {
  const rel = relation(seed, options);
  const r = rngOf(`engine-room:${rel.material}`);
  const cycle = r.range(0.8, 1.6) * 0.8 ** rel.depth;
  const pipe = deskRegister(r, { lo: 50, hi: 62, count: 5, octaves: rel.octaves });
  const valve = r.pick(VALVES);
  return {
    cycle,
    pipe,
    valve: { hz: valve.hz * 1.25 ** rel.octaves, q: valve.q },
    whistle: r.pick(scaleNotes(SCALES.pentatonic, 76, 81)),
  };
}

/**
 * @typedef {object} EngineRoomPerformer
 * @property {import('juggler/soundscape').SoundPerformer} api - What the room calls.
 * @property {(until: number) => void} tick - Schedule texture and recalls up to `until`.
 */

/**
 * One desk's machine.
 * @param {import('./ensemble.js').EngineRoomShared} shared - What the desks share.
 * @param {string} seed - The desk's seed.
 * @param {import('juggler/soundscape').PerformerOptions} options - Its buses and relations.
 * @param {() => void} onDispose - Called once when it is disposed.
 * @returns {EngineRoomPerformer} The performer.
 */
export function createPerformer(shared, seed, options, onDispose) {
  const { ctx } = shared;
  const { buses } = options;
  const mp = machinePersona(shared.rng, seed, options);
  const rng = shared.rng(`engine-room:perform:${seed}`);
  const pipe0 = mp.pipe[0] ?? 55;

  // Texture rings in a hull of its own so its tail ducks with it; gestures
  // and signals, which the room never ducks, share one that feeds the signal bus.
  const tex = routeInto(buses.texture, shared.hull);
  const cue = routeInto(buses.signal, shared.hull);
  const gestDry = gain(ctx);
  gestDry.connect(buses.gesture);
  /** @type {import('juggler/soundscape-kit').Dest} */
  const gest = { dry: gestDry, wet: cue.wet };
  const nodes = [...tex.nodes, ...cue.nodes, gestDry];

  let state = 'idle';
  let busy = 0.3;
  let stroke = 0;
  let groupLeft = 0;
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
   * @param {number} i
   * @returns {number} The pipe's `i`th note.
   */
  const pipe = (i) => mp.pipe[clamp(i, 0, mp.pipe.length - 1)] ?? pipe0;
  /** @returns {number} How far apart texture spreads for the crowd. */
  const spread = () => 1 / Math.sqrt(shared.density());

  // ── Texture: one mark per step; the pacer calls a step only while the
  // desk's loop runs, soon enough to keep the liveness rule. ──────────────

  /**
   * Thinking, preparing: the pump's valve ticking over, quicker when busy.
   * @param {number} t
   * @returns {number} When the next tick is due.
   */
  function valveTick(t) {
    v.tick(ctx, tex, { when: t, gain: db('tick') * jitter(1, 0.1), hz: mp.valve.hz, q: mp.valve.q, pipe: pipe0, back: stroke++ % 2 === 1 });
    return t + mp.cycle * lerp(2, 1, busy) * spread() * jitter(1, 0.04);
  }

  /**
   * Writing: the piston at work, a chuff a cycle, stronger when busy.
   * @param {number} t
   * @returns {number} When the next chuff is due.
   */
  function pistonChuff(t) {
    const accent = stroke++ % 2 === 0 ? 1 : 0.72;
    v.chuff(ctx, tex, { when: t, gain: db('chuff') * lerp(0.6, 1, busy) * accent * jitter(1, 0.08) });
    return t + mp.cycle * lerp(1.25, 0.8, busy) * spread() * jitter(1, 0.04);
  }

  /**
   * Reading: a ratchet worked slowly, in pulls.
   * @param {number} t
   * @returns {number} When the next click is due.
   */
  function ratchetClick(t) {
    if (groupLeft <= 0) groupLeft = rng.int(4, 7);
    v.ratchet(ctx, tex, { when: t, gain: db('ratchet') * jitter(1, 0.1), pipe: pipe0 });
    groupLeft--;
    const step = 0.35 + 0.2 * mp.cycle;
    return t + (groupLeft > 0 ? step : step + rng.range(1.2, 2.4) * spread());
  }

  /**
   * Searching: chain paying out through the winch, then a pause.
   * @param {number} t
   * @returns {number} When the next run is due.
   */
  function winchRun(t) {
    const last = v.winch(ctx, tex, { when: t, gain: db('winch'), pipe: pipe(1), n: rng.int(8, 12), rng });
    return last + rng.range(1, 2.2) * spread();
  }

  /**
   * Web: the radio room through the bulkhead, now and then.
   * @param {number} t
   * @returns {number} When the next burst is due.
   */
  function radioBurst(t) {
    v.radio(ctx, tex, { when: t, gain: db('radio'), whistle: mp.whistle, rng });
    return t + rng.range(2.5, 4.5) * spread();
  }

  /**
   * Editing: a wrench on the pipework, one to three clanks.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function wrench(t) {
    const n = rng.int(1, 3);
    let at = t;
    for (let k = 0; k < n; k++) {
      v.clank(ctx, tex, { when: at, gain: db('clank') * (1 - 0.15 * k) * jitter(1, 0.08), midi: pipe(rng.int(0, 2)) });
      at += rng.range(0.22, 0.35);
    }
    return t + rng.range(1.8, 3.2) * spread();
  }

  /**
   * Run: the piston driven faster, steam on every other stroke.
   * @param {number} t
   * @returns {number} When the next stroke is due.
   */
  function steamStroke(t) {
    const s = stroke++;
    v.chuff(ctx, tex, { when: t, gain: db('piston') * (s % 2 === 0 ? 1 : 0.75) * jitter(1, 0.08) });
    if (s % 2 === 0) v.hiss(ctx, tex, { when: t + 0.05, gain: db('steam'), duration: 0.22, attack: 0.03 });
    return t + mp.cycle * 0.6 * jitter(1, 0.04);
  }

  /**
   * Long run: a soft piston thump every few seconds.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function pistonThump(t) {
    v.chuff(ctx, tex, { when: t, gain: db('thump') * jitter(1, 0.08), hz: 380 });
    return t + rng.range(2.6, 3.4);
  }

  /**
   * Compacting: the press groans and comes down.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function pressCycle(t) {
    v.press(ctx, tex, { when: t, gain: db('press'), pipe: pipe0 });
    return t + rng.range(4.5, 6);
  }

  /**
   * Retrying: the starter cranks two or three times and catches.
   * @param {number} t
   * @returns {number} When the next is due.
   */
  function starter(t) {
    v.crank(ctx, tex, { when: t, gain: db('crank'), n: rng.int(2, 3) });
    return t + rng.range(4.5, 6);
  }

  /**
   * One step of the current state's texture.
   * @param {number} t
   * @returns {number} When the next step is due.
   */
  function textureStep(t) {
    switch (state) {
      case 'thinking':
      case 'preparing': return valveTick(t);
      case 'writing': return pistonChuff(t);
      case 'search': return winchRun(t);
      case 'web': return radioBurst(t);
      case 'edit': return wrench(t);
      case 'run': return steamStroke(t);
      case 'long': return pistonThump(t);
      case 'compacting': return pressCycle(t);
      case 'retrying': return starter(t);
      case 'stalled':
        v.knock(ctx, tex, { when: t, gain: db('knock'), pipe: pipe0 });
        return t + KNOCK_EVERY;
      default: return ratchetClick(t); // read, other, and a state a later version adds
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
        v.ratchet(ctx, gest, { when, gain: g, pipe: pipe0 });
        break;
      case 'start:search':
        v.winch(ctx, gest, { when, gain: g * 0.9, pipe: pipe(1), n: 5, rng });
        break;
      case 'start:web':
        v.blip(ctx, gest, { when, gain: g, whistle: mp.whistle });
        break;
      case 'start:edit':
        v.clank(ctx, gest, { when, gain: g, midi: pipe(rng.int(0, 2)) });
        break;
      case 'start:run':
        v.valveOpen(ctx, gest, { when, gain: db('enter', -4), hissGain: g });
        break;
      case 'end:run':
        if (detail?.ok) v.valveClose(ctx, gest, { when, gain: g });
        else v.gasket(ctx, gest, { when, gain: g, rng });
        break;
      default:
        return;
    }
    shared.log({ t: when, cls: 'gesture', kind, played: true });
  }

  // ── Signals ───────────────────────────────────────────────────────────

  /**
   * The call: sonar for a question, the telegraph's double bell for an
   * approval. A recall is the same, softer each time.
   * @param {'question'|'approval'} kind
   * @param {number} when
   * @param {number} n - 0 for the call, then each recall.
   */
  function call(kind, when, n) {
    const g = n === 0 ? db('call') : db('quiet', -2 * (n - 1));
    if (kind === 'question') shared.sonar(cue, { when, gain: g, midi: SONAR_MIDI });
    else shared.telegraph(cue, { when, gain: g, midi: TELEGRAPH_MIDI });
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
        v.clunk(ctx, cue, { when, gain: db('quiet'), pipe: pipe0 });
        break;
      case 'stalled':
        v.windDown(ctx, cue, { when, gain: db('signal', -2), hz: mp.valve.hz, q: mp.valve.q, pipe: pipe0 });
        break;
      case 'frustrated': {
        const strain = typeof detail === 'object' ? detail.strain : 3;
        v.engineKnock(ctx, cue, { when, gain: db('signal', -2), strain, pipe: pipe0, rng });
        break;
      }
      case 'done':
        recaller.cancel();
        shared.shipsBell(cue, { when, gain: db('signal', -2), midi: BELL_MIDI });
        break;
      case 'failed':
        recaller.cancel();
        // After a call, the most noticeable thing here, as in Orrery.
        v.horn(ctx, cue, { when, gain: db('call', 1) });
        break;
      case 'cancelled':
        recaller.cancel();
        v.clunk(ctx, cue, { when, gain: db('quiet'), pipe: pipe0 - 5 });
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
        groupLeft = 0;
        if (next === 'preparing') v.swell(ctx, tex, { when, gain: db('swell') });
        if (next === 'long') v.whine(ctx, tex, { when, gain: db('whine'), to: pipe(4) + 12 });
        // A stall marks itself with its signal; a run opens on its valve's
        // hiss and a long run on the turbine, so their texture waits for them.
        if (next === 'stalled') pacer.resume(when + KNOCK_EVERY);
        else if (next === 'long') pacer.resume(when + 3.4);
        else if (next === 'run') pacer.resume(when + 0.9);
        else if (next === 'preparing') pacer.resume(when + 1.2);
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
      groupLeft = 0;
      recaller.cancel();
      pacer.set(state, when);
      pacer.resume(state === 'stalled' ? when + KNOCK_EVERY : when + 0.1);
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
