//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import { reportFault } from '../../utils/fault-report.js';
import { acquireAudio } from '../../utils/audio-engine.js';
import { hashSeed, makeRng } from './rng.js';

/**
 * The room for ambient activity sounds: one desk per conversation, all played
 * by one soundscape (`juggler/soundscape`). The activity model decides what
 * happened; the room decides what may be heard and when; the soundscape decides only
 * what it sounds like.
 *
 * The room owns every policy, so every soundscape gets it and none can skip it:
 * - **Gesture budget.** Only gestures the soundscape declares are considered. A read
 *   or search within `coalesce` seconds of the desk's last one is folded into
 *   it; nothing but a `start:run` plays within `roomGap` of another gesture
 *   anywhere; with `crowdAt` desks working, half the reads, searches and edits
 *   are skipped (seeded, so a render repeats).
 * - **Signals** are never dropped and never pile up: one that arrives while
 *   another holds the room starts when that one's span is through.
 * - **Ducking.** Texture and bed dip under a signal by `duckDb`, or more if
 *   the signal needs it (a failed turn clears the room by 10 dB).
 * - **Crowd.** Texture scales by n^-0.4 as desks work at once; the bed fades in
 *   while anyone works (waiting and stalled are not work).
 * - **Mix.** Per desk a mute, a 4.5 kHz top cap and a pan within ±0.7; then a
 *   limiter and a capped master volume on the sum.
 * - **Leaving.** A desk that leaves with a signal still to ring (a sub-thread's
 *   `done`, and its `thread.end` in the same batch) retires rather than going at
 *   once: it stops counting as a desk, its texture falls silent and it is put to
 *   rest (so nothing recalls), and its performer is disposed once the signal
 *   has rung out. Otherwise it goes at once.
 *
 * **Isolation.** Every call into the soundscape is caught. A throw is reported as
 * `soundscape:<id>`; after `faultLimit` of them the room disconnects, reports
 * `sonic` once, releases its engine lease and ignores the soundscape from then on.
 * The attention chime does not go through the room, so it keeps playing.
 *
 * The room holds an audio-engine lease from creation until it is disposed,
 * faded out or switched off, so the shared context does not park under it.
 * It is bound to one context: when the engine rebuilds its context, whoever
 * owns the room disposes it and builds another (`onContextRebuilt`).
 * @module services/sonic/room
 */

/**
 * @typedef {object} RoomTunables
 * @property {number} roomGap - Minimum seconds between gestures anywhere in the room.
 * @property {number} coalesce - Reads/searches on one desk within this many seconds make one gesture.
 * @property {number} crowdAt - Working desks at which reads, searches and edits are thinned.
 * @property {number} duckDb - How far texture dips under a signal.
 * @property {number} topHz - Each desk's top cap.
 * @property {number} master - Master gain at full volume.
 * @property {number} faultLimit - Faults before the soundscape is switched off.
 */

/** @type {Readonly<RoomTunables>} */
const ROOM_DEFAULTS = Object.freeze({
  roomGap: 0.35,
  coalesce: 4,
  crowdAt: 4,
  duckDb: 6,
  topHz: 4500,
  master: 0.8,
  faultLimit: 3,
});

/** @type {Readonly<Record<string, number>>} How long each signal holds the room before the next may start. */
const SIGNAL_SPAN = Object.freeze({ call: 2.2, stalled: 1.2, frustrated: 2, done: 1.6, failed: 3.2, cancelled: 1.2 });

/** @type {Readonly<Record<string, readonly [number, number]>>} Signal → [seconds, dB] texture ducks under it. */
const SIGNAL_DUCK = Object.freeze({
  call: [2.5, 6], stalled: [1.5, 6], frustrated: [2.2, 6], done: [2.5, 6], failed: [3.8, 10],
});

/** Seconds a signal is let ring past its span (or past its start, for one with none) before a leaving desk goes. */
const SIGNAL_TAIL = 2.5;

/** States in which a desk is not working. */
const IDLE_STATES = new Set(['idle', 'waiting', 'stalled']);

/** Stereo positions stay within this, so no desk sits in one ear. */
const PAN_LIMIT = 0.7;

/**
 * Where each desk sits in the stereo field: spread evenly within ±0.6, in the
 * order of their conversations in `order` (a desk's conversation is its id up
 * to the first `/`), each conversation's root first and its sub-threads after
 * it in the order they joined. Conversations `order` does not name come last,
 * in the order they joined.
 * @param {string[]} ids - The desks, in the order they joined.
 * @param {string[]} order - Conversation ids, left to right.
 * @returns {Map<string, number>} Each desk's pan.
 */
export function placeDesks(ids, order) {
  const rank = new Map(order.map((conv, i) => [conv, i]));
  /** @type {Map<string, number>} Each unnamed conversation's first join. */
  const joined = new Map();
  /**
   * @param {string} id
   * @returns {string} The desk's conversation.
   */
  const convOf = (id) => id.split('/', 1)[0] ?? id;
  ids.forEach((id, i) => { if (!joined.has(convOf(id))) joined.set(convOf(id), i); });
  /**
   * @param {string} conv
   * @returns {number} Where the conversation sits.
   */
  const keyOf = (conv) => rank.get(conv) ?? order.length + (joined.get(conv) ?? 0);
  const sorted = ids.map((id, i) => ({ id, i, conv: convOf(id) })).sort((a, b) => keyOf(a.conv) - keyOf(b.conv)
    || Number(a.id !== a.conv) - Number(b.id !== b.conv) || a.i - b.i);
  const n = sorted.length;
  return new Map(sorted.map(({ id }, i) => [id, n <= 1 ? 0 : 1.2 * (i / (n - 1) - 0.5)]));
}

/** @typedef {'texture'|'gesture'|'signal'|'bed'|'mix'} RoomTap */

/**
 * @typedef {object} RoomOptions
 * @property {BaseAudioContext} ctx - The context to play in.
 * @property {import('juggler/soundscape').default} soundscape - The soundscape instance.
 * @property {string} soundscapeId - `<extension id>/<soundscape id>`, for fault reports.
 * @property {AudioNode} [output] - Where the room's mix goes (default `ctx.destination`).
 * @property {string} [seed] - Seed for the room's own choices (crowd thinning).
 * @property {number} [volume] - 0..1.
 * @property {Partial<RoomTunables>} [tunables] - Overrides of {@link ROOM_DEFAULTS}.
 * @property {(source: string, error: unknown, detail?: object) => void} [report] - Fault reporter.
 * @property {(name: string) => () => void} [acquire] - Takes an audio-engine lease; returns its release.
 * @property {(entry: object) => void} [onLog] - Trace of the room's decisions and the soundscape's log.
 * @property {(fn: () => void, ms: number) => () => void} [later] - Runs `fn` once, later; returns its cancel. For a leaving desk's tail.
 * @property {import('juggler/soundscape').SampleBank} [samples] - The soundscape's decoded recordings, from `loadSamples` (default: none).
 * @property {Partial<Record<RoomTap, AudioNode>>} [taps] - Where each bus is also sent, unchanged, to be
 *   metered (the Soundscape Lab): every desk's texture, gesture and signal bus and the bed where they
 *   enter the room (where `PEAK_LIMITS` are measured), and the mix after the limiter, before the volume.
 */

/**
 * @typedef {object} Room
 * @property {(id: string, options?: {parentId?: string, depth?: number}) => void} addDesk - A desk joins
 *   (a desk is also added on its first output; add it first to say whose sub-thread it is).
 * @property {(id: string, when: number) => void} removeDesk - A desk leaves.
 * @property {(order: string[]) => void} arrange - Lay the desks out by conversation, left to right (see {@link placeDesks}).
 * @property {(out: import('./activity-model.js').ActivityOutput, when: number, options?: {audition?: boolean}) => void} apply - Play one
 *   model output at audio time `when`. An audition (a sound asked for by name, in the Soundscape Lab) is
 *   outside the gesture budget: a gesture the soundscape declares always plays.
 * @property {(snapshot: {desk: string, state: string, detail?: string, busyness: number, strain: number}[], when: number) => void} restore - Take up states silently.
 * @property {(until: number) => void} advance - Let the soundscape schedule up to `until`.
 * @property {(id: string, muted: boolean, when: number) => void} setMute - Mute one desk.
 * @property {(volume: number, when: number) => void} setVolume - Room volume, 0..1.
 * @property {(when: number, seconds?: number) => void} fadeOut - Fade to silence, then let the engine park.
 * @property {() => void} dispose - Stop now and disconnect everything.
 * @property {boolean} disabled - Whether the soundscape was switched off after repeated faults.
 */

/**
 * @typedef {object} Desk
 * @property {string} id - The desk's id.
 * @property {string} state - Its dominant state.
 * @property {import('juggler/soundscape').SoundPerformer|null} perf - Its performer (null when creation threw).
 * @property {GainNode} share - Texture crowd share.
 * @property {GainNode} duck - Texture duck.
 * @property {GainNode} mute - Desk mute.
 * @property {StereoPannerNode} pan - Desk placement.
 * @property {AudioNode[]} nodes - Everything to disconnect when it leaves.
 * @property {number} lastQuietAt - When its last read or search gesture was offered.
 * @property {number} ringsUntil - Audio time its last signal has rung out by.
 * @property {(() => void)|null} cancel - Cancels a retiring desk's going.
 */

/** A soundscape's recordings when none were loaded. */
const NO_RECORDINGS = Object.freeze({ get: () => null, has: () => false });

/**
 * Seconds → a gain, from decibels.
 * @param {number} db - Level in dB.
 * @returns {number} Linear gain.
 */
const dbToGain = (db) => 10 ** (db / 20);

/**
 * Freeze a param at its value at `when`, dropping anything scheduled after.
 * @param {AudioParam} param - The param.
 * @param {number} when - Audio time.
 */
function holdParam(param, when) {
  if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(when);
  else param.cancelScheduledValues(when);
}

/**
 * Whether a gesture kind matches one of a soundscape's declared patterns.
 * @param {string[]|undefined} patterns - `MANIFEST.gestures`, or undefined for all.
 * @param {string} kind - The gesture.
 * @returns {boolean} Whether the soundscape plays it.
 */
export function declares(patterns, kind) {
  if (!patterns) return true;
  const [edge] = kind.split(':');
  return patterns.some((p) => p === kind || p === `${edge}:*`);
}

/**
 * Create the room.
 * @param {RoomOptions} options - Room options.
 * @returns {Room} The room.
 */
export function createRoom({
  ctx, soundscape, soundscapeId, output = ctx.destination, seed = 'room', volume = 1, tunables = {},
  report = reportFault, acquire = acquireAudio, onLog, samples = NO_RECORDINGS, taps = {},
  later = (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
}) {
  const tun = { ...ROOM_DEFAULTS, ...tunables };
  const manifest = /** @type {typeof import('juggler/soundscape').default} */ (soundscape.constructor).MANIFEST;
  const declared = manifest?.gestures;
  const rng = makeRng(seed);
  const source = `soundscape:${soundscapeId}`;
  /** @param {object} entry - A trace entry. */
  const log = (entry) => { onLog?.(entry); };

  /**
   * @param {number} [v]
   * @returns {GainNode} A gain node.
   */
  const gain = (v = 1) => {
    const g = ctx.createGain();
    g.gain.value = v;
    return g;
  };

  // Sum → limiter → master → output.
  const sum = gain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -14;
  limiter.knee.value = 6;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;
  const master = gain(tun.master * Math.max(0, Math.min(1, volume)));
  sum.connect(limiter).connect(master).connect(output);
  if (taps.mix) limiter.connect(taps.mix);

  // The bed: centred, ducked, faded in while anyone works.
  const bedIn = gain();
  const bedDuck = gain();
  const bedFade = gain(0);
  bedIn.connect(bedDuck).connect(bedFade);
  if (taps.bed) bedIn.connect(taps.bed);
  const bedCap = topCap(bedFade);
  bedCap.connect(sum);

  /** @type {Map<string, Desk>} */
  const desks = new Map();
  /** @type {Set<Desk>} Desks that left with a signal still ringing. */
  const retiring = new Set();
  let working = 0;
  let waiting = 0;
  let lastGestureAt = -Infinity;
  let signalFree = -Infinity;
  let faults = 0;
  let disabled = false;
  /** @type {(() => void)|null} */
  let release = acquire('soundscape');
  /** @type {import('juggler/soundscape').SoundEnsemble|null} */
  let ensemble = null;

  /**
   * Two cascaded low-passes after `input`.
   * @param {AudioNode} input
   * @returns {AudioNode} The capped output.
   */
  function topCap(input) {
    const a = ctx.createBiquadFilter();
    const b = ctx.createBiquadFilter();
    for (const f of [a, b]) {
      f.type = 'lowpass';
      f.frequency.value = tun.topHz;
      f.Q.value = 0.6;
    }
    input.connect(a).connect(b);
    return b;
  }

  /**
   * Call into the soundscape, counting what it throws.
   * @template T
   * @param {string} what - What was called, for the report.
   * @param {() => T} fn - The call.
   * @returns {T|undefined} Its result, or undefined when it threw or the soundscape is off.
   */
  function guard(what, fn) {
    if (disabled) return undefined;
    try {
      return fn();
    } catch (err) {
      faults++;
      report(source, err, { call: what });
      if (faults >= tun.faultLimit) switchOff();
      return undefined;
    }
  }

  /** Switch the soundscape off for good, once. */
  function switchOff() {
    if (disabled) return;
    disabled = true;
    report('sonic', new Error(`${soundscapeId} switched off after ${faults} faults`));
    teardown();
  }

  /** Silence the room, disconnect every desk and dispose the ensemble. */
  function teardown() {
    master.disconnect();
    for (const desk of [...desks.values(), ...retiring]) {
      desk.cancel?.();
      for (const n of desk.nodes) n.disconnect();
    }
    retiring.clear();
    try {
      ensemble?.dispose();
    } catch (err) {
      report(source, err, { call: 'dispose' });
    }
    letGo();
  }

  /** Release the engine lease, once. */
  function letGo() {
    release?.();
    release = null;
  }

  /** @type {import('juggler/soundscape').SoundscapeHost} */
  const host = {
    ctx,
    bed: bedIn,
    rng: (s) => makeRng(s),
    log: (entry) => log({ ...entry, from: 'soundscape' }),
    samples,
  };
  ensemble = guard('createEnsemble', () => soundscape.createEnsemble(host)) ?? null;
  if (!ensemble && !disabled) switchOff();

  /** @type {string[]} Conversations left to right, as last arranged. */
  let order = [];

  /** Spread the desks across the stereo field (see {@link placeDesks}). */
  function layout() {
    const pans = placeDesks([...desks.keys()], order);
    for (const desk of desks.values()) {
      const p = pans.get(desk.id) ?? 0;
      desk.pan.pan.setTargetAtTime(Math.max(-PAN_LIMIT, Math.min(PAN_LIMIT, p)), ctx.currentTime, 0.05);
    }
  }

  /**
   * @param {string} id
   * @param {{parentId?: string, depth?: number}} [options]
   * @returns {Desk} The desk.
   */
  function addDesk(id, { parentId, depth = 0 } = {}) {
    const existing = desks.get(id);
    if (existing) return existing;
    const texture = gain();
    const share = gain(crowdShare());
    const duck = gain();
    const gesture = gain();
    const signal = gain();
    const mute = gain();
    texture.connect(share).connect(duck).connect(mute);
    gesture.connect(mute);
    signal.connect(mute);
    for (const [bus, node] of /** @type {const} */ ([['texture', texture], ['gesture', gesture], ['signal', signal]])) {
      const tap = taps[bus];
      if (tap) node.connect(tap);
    }
    const pan = ctx.createStereoPanner();
    topCap(mute).connect(pan).connect(sum);
    /** @type {Desk} */
    const desk = {
      id, state: 'idle', perf: null, share, duck, mute, pan,
      nodes: [texture, share, duck, gesture, signal, mute, pan], lastQuietAt: -Infinity, ringsUntil: -Infinity, cancel: null,
    };
    desks.set(id, desk);
    const deskSeed = seedOf(id);
    desk.perf = guard('createPerformer', () => ensemble?.createPerformer(deskSeed, {
      buses: { texture, gesture, signal },
      ...(parentId ? { parentSeed: seedOf(parentId) } : {}),
      depth,
    })) ?? null;
    layout();
    return desk;
  }

  /**
   * A desk's seed: stable for its id, and no more revealing than a hash.
   * @param {string} id
   * @returns {string} The seed.
   */
  function seedOf(id) {
    return hashSeed(id).toString(36);
  }

  /** @returns {number} Texture share per desk for the current crowd. */
  function crowdShare() {
    return working <= 1 ? 1 : working ** -0.4;
  }

  /**
   * Recount working and waiting desks; on a change, rescale and tell the soundscape.
   * A desk waiting on someone, or stalled, is not working: the bed and the
   * crowd follow work, and a wait nobody answers would otherwise hold them on
   * for as long as it stands.
   * @param {number} when
   */
  function recount(when) {
    let w = 0;
    let q = 0;
    for (const desk of desks.values()) {
      if (!IDLE_STATES.has(desk.state)) w++;
      if (desk.state === 'waiting') q++;
    }
    if (w === working && q === waiting) return;
    const workingChanged = w !== working;
    working = w;
    waiting = q;
    if (workingChanged) {
      const share = crowdShare();
      for (const desk of desks.values()) {
        holdParam(desk.share.gain, when);
        desk.share.gain.setTargetAtTime(share, when, 0.8);
      }
      holdParam(bedFade.gain, when);
      bedFade.gain.setTargetAtTime(working > 0 ? 1 : 0, when, working > 0 ? 1.5 : 3);
    }
    guard('roomChanged', () => ensemble?.roomChanged({ working, waiting }, when));
  }

  /**
   * Dip texture and bed under a signal.
   * @param {number} when
   * @param {number} seconds
   * @param {number} depthDb
   */
  function duckAll(when, seconds, depthDb) {
    const low = dbToGain(-Math.max(depthDb, tun.duckDb));
    for (const g of [...[...desks.values()].map((d) => d.duck), bedDuck]) {
      holdParam(g.gain, when);
      g.gain.setTargetAtTime(low, when, 0.12);
      g.gain.setTargetAtTime(1, when + seconds, 0.8);
    }
    log({ t: when, cls: 'duck', seconds, db: depthDb });
  }

  /**
   * The gesture budget.
   * @param {Desk} desk
   * @param {string} kind
   * @param {{ok: boolean, long: boolean}|undefined} detail - What it carried, for the log.
   * @param {number} when
   * @param {boolean} audition - Asked for by name: outside the budget.
   * @returns {boolean} Whether the gesture plays.
   */
  function admit(desk, kind, detail, when, audition) {
    if (!declares(declared, kind)) return false;
    const entry = { t: when, desk: desk.id, cls: 'gesture', kind, ...(detail ? { detail } : {}) };
    if (audition) {
      lastGestureAt = when;
      log({ ...entry, played: true });
      return true;
    }
    /**
     * @param {string} why
     * @returns {false} The gesture does not play.
     */
    const refuse = (why) => {
      log({ ...entry, played: false, why });
      return false;
    };
    const quiet = kind === 'start:read' || kind === 'start:search';
    if (quiet) {
      const recent = when - desk.lastQuietAt < tun.coalesce;
      desk.lastQuietAt = when;
      if (recent) return refuse('coalesced');
    }
    if (kind !== 'start:run' && when - lastGestureAt < tun.roomGap) return refuse('room busy');
    if (working >= tun.crowdAt && (quiet || kind === 'start:edit') && rng.chance(0.5)) return refuse('crowd');
    lastGestureAt = when;
    log({ ...entry, played: true });
    return true;
  }

  return {
    get disabled() {
      return disabled;
    },

    addDesk(id, options) {
      if (!disabled) addDesk(id, options);
    },

    arrange(next) {
      order = [...next];
      if (!disabled) layout();
    },

    removeDesk(id, when) {
      const desk = desks.get(id);
      if (!desk) return;
      desks.delete(id);
      const perf = desk.perf;
      /** Dispose its performer and disconnect it. */
      const go = () => {
        guard('dispose', () => perf?.dispose());
        for (const n of desk.nodes) n.disconnect();
      };
      if (desk.ringsUntil > when && !disabled) {
        // Its last signal is still to ring: its work falls silent now, and it
        // goes once that has rung out.
        holdParam(desk.share.gain, when);
        desk.share.gain.setTargetAtTime(0, when, 0.1);
        if (desk.state !== 'idle') {
          const prev = desk.state;
          desk.state = 'idle';
          guard('setState', () => perf?.setState('idle', when, { prev }));
        }
        retiring.add(desk);
        desk.cancel = later(() => {
          if (retiring.delete(desk)) go();
        }, Math.max(0, (desk.ringsUntil - ctx.currentTime) * 1000));
        log({ t: when, desk: id, cls: 'leave', why: `rings until ${desk.ringsUntil.toFixed(1)}` });
      } else {
        go();
      }
      layout();
      recount(when);
    },

    apply(out, when, { audition = false } = {}) {
      if (disabled) return;
      const desk = addDesk(out.desk);
      const perf = desk.perf;
      switch (out.type) {
        case 'state': {
          desk.state = out.state;
          guard('setState', () => perf?.setState(out.state, when, { prev: out.prev, ...(out.detail ? { detail: out.detail } : {}) }));
          recount(when);
          return;
        }
        case 'gesture':
          if (admit(desk, out.kind, out.detail, when, audition)) guard('gesture', () => perf?.gesture(out.kind, when, out.detail));
          return;
        case 'signal': {
          const span = SIGNAL_SPAN[out.kind];
          const at = span === undefined ? when : Math.max(when, signalFree);
          if (span !== undefined) signalFree = at + span;
          log({
            t: when, desk: desk.id, cls: 'signal', kind: out.kind, ...(out.detail === undefined ? {} : { detail: out.detail }), played: true,
            ...(at > when + 0.01 ? { why: `delayed ${(at - when).toFixed(1)} s` } : {}),
          });
          const duck = SIGNAL_DUCK[out.kind];
          if (duck) duckAll(at, duck[0], duck[1]);
          desk.ringsUntil = Math.max(desk.ringsUntil, at + (span ?? 0) + SIGNAL_TAIL);
          guard('signal', () => perf?.signal(out.kind, at, out.detail));
          return;
        }
        case 'levels':
          guard('setLevels', () => perf?.setLevels(out.busyness, out.strain, when));
          return;
        default:
      }
    },

    restore(snapshot, when) {
      if (disabled) return;
      for (const snap of snapshot) {
        const desk = addDesk(snap.desk);
        desk.state = snap.state;
        const perf = desk.perf;
        guard('restore', () => perf?.restore({
          state: snap.state, busyness: snap.busyness, strain: snap.strain, ...(snap.detail ? { detail: snap.detail } : {}),
        }, when));
      }
      recount(when);
    },

    advance(until) {
      guard('advance', () => ensemble?.advance(until));
    },

    setMute(id, muted, when) {
      const desk = desks.get(id);
      if (!desk) return;
      holdParam(desk.mute.gain, when);
      desk.mute.gain.setTargetAtTime(muted ? 0 : 1, when, 0.05);
    },

    setVolume(v, when) {
      holdParam(master.gain, when);
      master.gain.setTargetAtTime(tun.master * Math.max(0, Math.min(1, v)), when, 0.05);
    },

    fadeOut(when, seconds = 1.5) {
      holdParam(master.gain, when);
      master.gain.setTargetAtTime(0, when, seconds / 4);
      const ms = Math.max(0, (when + seconds - ctx.currentTime) * 1000);
      setTimeout(letGo, ms);
    },

    dispose() {
      if (disabled) return;
      disabled = true;
      for (const desk of [...desks.values(), ...retiring]) {
        const perf = desk.perf;
        try {
          perf?.dispose();
        } catch (err) {
          report(source, err, { call: 'dispose' });
        }
      }
      teardown();
    },
  };
}
