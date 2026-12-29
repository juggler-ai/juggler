//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The Soundscape Lab's engine: one live room on the shared audio context,
 * played by hand, so a sound can be heard on demand, judged, changed and heard
 * again. The Soundscape Lab pin (`@juggler/core`) is its face.
 *
 * **Driven directly.** {@link Lab.state}, {@link Lab.gesture},
 * {@link Lab.signal} and {@link Lab.levels} go into `room.apply` as
 * activity-model outputs, skipping the model, so a button plays exactly the
 * purpose it names (`SOUND_PURPOSES` in `juggler/soundscape`). The room's
 * policy still applies — gesture budget, signal staggering, ducking — because
 * that is what a user hears, and whatever it holds back is in the trace with
 * its reason. An {@link Lab.audition}, a sound asked for by name, is the one
 * exception: it is outside the gesture budget, so pressing the same sound
 * twice plays it twice. The lab keeps each desk's state, so it can pass `prev`.
 *
 * **Silent by design.** {@link silentPurposes} renders each purpose offline,
 * as an audition plays it alone, and names those that make no sound on a
 * soundscape (idle and waiting, by the rules; others by the soundscape's choice).
 *
 * **Driven by a scenario.** {@link Lab.playScenario} feeds one of the
 * situations in `scenarios.js` through a fresh activity model, as the
 * settings Preview does, on the scenario's own desks, so the lab's desks are
 * left as they were and the buttons can still be played on them. Real time is
 * kept (a soundscape's recalls are its own business); {@link Lab.skipScenario}
 * jumps the quiet stretch to the next event.
 *
 * **Desks** are named by their seed (`lab-1`…), since the room seeds a desk
 * from its id; {@link Lab.reseed} gives every desk a new one, to hear the range
 * a soundscape's personas cover. A sub-thread's id is its parent's and a
 * number (`lab-1/1`), which keeps it beside its parent in the stereo field.
 *
 * **Rebuilt, silently.** A new class under the soundscape's key (an extension
 * reload: {@link Lab.refresh}), a switch to another soundscape, or a rebuilt
 * audio context gets a new room, given every desk's state with `restore`,
 * which is silent. A reload stamps {@link LabStatus.reloadedAt}.
 *
 * **Who is heard.** From the first sound until {@link Lab.stop}, the lab mutes
 * the live soundscape in every window (`live-mute.js`), unless told not to
 * ({@link Lab.setMuting}). Stopping, or {@link Lab.dispose}, lets it go, and
 * the user choosing a sound mode or soundscape anywhere stops the lab
 * (`requestRelease` in `live-mute.js`): their choice is to hear live sound.
 * It is this window's one audition while it plays (`audition.js`), so the
 * settings Preview stops when it starts, and it stops when the Preview does.
 *
 * **It always comes to rest.** Audio that cannot be started, recordings that
 * fail, or a room that throws as it is built stop the lab (and let the live
 * soundscape go) rather than leave it playing nothing. A soundscape chosen
 * while another is loading is built when that load is dropped; one whose
 * extension is disabled or removed stops the lab, and the choice goes with it.
 *
 * **Faults** a soundscape throws are kept for the lab to show, as well as
 * reported as usual; after the room's fault limit the room switches the
 * soundscape off and {@link Lab.restart} builds a fresh one.
 * @module services/sonic/lab
 */

import { createActivityModel } from './activity-model.js';
import { createRoom, declares } from './room.js';
import { nextScenarioEvent } from './scenarios.js';
import { liveMute } from './live-mute.js';
import { beginAudition, endAudition } from './audition.js';
import { availableSoundscapes, sameSoundscape } from './soundscapes.js';
import { REGISTRIES_RELOADED } from '../../registries/reload-registries.js';
import { audioSink, onContextRebuilt, runOnContext } from '../../utils/audio-engine.js';
import { reportFault } from '../../utils/fault-report.js';
import { cachedMachinePref, setMachinePref } from '../prefs.js';
import { extractErrorMessage } from '../../../sdk/lib/error-utils.js';
import { loadSamples, needsLoading, NO_SAMPLES, SOUND_PURPOSES } from '../../../sdk/soundscape.js';
import { checkSoundscape, LIVENESS_GAP, STALLED_GAP } from '../../../sdk/soundscape-kit.js';
import { makeRng } from './rng.js';

const PUMP_MS = 100;
/** How far past the audio clock the soundscape is scheduled. */
const LOOKAHEAD = 0.3;
/** Seconds between a press and its sound, so the soundscape is scheduled ahead of the clock. */
const LATENCY = 0.08;
const FADE = 0.6;
/** Trace lines kept. */
const TRACE_LIMIT = 400;
/** Milliseconds of working room heard before a sound auditioned in context. */
const LEAD_IN_MS = 1500;
/** What the other desks do when a sound is auditioned in context. */
const CONTEXT_STATES = Object.freeze(['edit', 'thinking', 'read', 'writing', 'search']);
/** The busyness the other desks work at in context. */
const CONTEXT_BUSYNESS = 0.6;
/** Samples each meter reads at once: at least the gap between reads, so no peak falls between two. */
const METER_WINDOW = 8192;
/** @type {readonly import('./room.js').RoomTap[]} */
const TAPS = Object.freeze(['texture', 'gesture', 'signal', 'bed', 'mix']);

/**
 * @typedef {object} LabDesk
 * @property {string} id - Its id, which is also its seed.
 * @property {string} [parentId] - The desk it is a sub-thread of.
 * @property {number} depth - Sub-thread depth: 0 for a desk of its own.
 * @property {string} state - Its current state.
 * @property {string} [detail] - The state's detail.
 * @property {number} busyness - 0..1.
 * @property {number} strain - 0 or more.
 */

/**
 * One line of the trace: the room's decisions, the soundscape's own log, and
 * what the lab asked for.
 * @typedef {object} LabTraceEntry
 * @property {number} at - Seconds since the lab's room was first built.
 * @property {string} cls - `state`, `gesture`, `signal`, `levels`, `restore`, `duck`, `fault`, or the soundscape's own.
 * @property {string} [desk] - The desk.
 * @property {string} [kind] - What was played or asked for.
 * @property {unknown} [detail] - What it carried.
 * @property {boolean} [played] - For a gesture: whether the room let it play.
 * @property {string} [why] - Why it was held back or delayed.
 * @property {'lab'|'room'|'soundscape'} from - Who wrote it.
 */

/**
 * @typedef {object} LabRoom
 * @property {AudioContext} ac - The context it plays on.
 * @property {import('./room.js').Room} room - The room.
 * @property {string} key - The soundscape it plays.
 * @property {unknown} SoundscapeClass - The class it plays.
 * @property {Record<import('./room.js').RoomTap, AnalyserNode>} meters - What each of the room's taps hears.
 */

/**
 * What one bus measured over the last {@link METER_WINDOW} of audio, in dBFS.
 * @typedef {object} BusLevel
 * @property {number} peak - The highest sample.
 * @property {number} rms - The root mean square.
 */

/**
 * @typedef {object} LabFault
 * @property {number} at - Seconds since the lab's room was first built.
 * @property {string} source - `soundscape:<key>` or `sonic`.
 * @property {string} message - What was thrown.
 * @property {string} [stack] - Where.
 * @property {string} [call] - Which soundscape call threw.
 */

/**
 * @typedef {object} LabStatus
 * @property {import('./soundscapes.js').SoundscapeChoice|null} soundscape - The soundscape the lab plays.
 * @property {boolean} playing - Whether a room is up or being built.
 * @property {boolean} disabled - Whether the room switched the soundscape off after faults.
 * @property {LabFault[]} faults - Faults since the soundscape was last chosen, reloaded or restarted.
 * @property {number|null} reloadedAt - Wall-clock ms of the last reload that replaced the class.
 * @property {boolean} muting - Whether the lab mutes the live soundscape while it plays.
 * @property {{ slot: string, loaded: boolean }[]} recordings - Each recording the soundscape names (`SAMPLES`) and whether
 *   the room playing has it, or plays its synthesised stand-in; empty before a room is built, or with none named.
 */

/**
 * @typedef {object} AuditionOptions
 * @property {string} desk - The desk to play it on.
 * @property {boolean} inContext - Play it in a working room (other desks busy, the desk itself running) rather than alone.
 * @property {number} [strain] - For `frustrated`, the strain it carries.
 */

/**
 * Where a playing scenario stands.
 * @typedef {object} ScenarioStatus
 * @property {import('./scenarios.js').Scenario} scenario - What plays.
 * @property {number} elapsed - Scenario seconds heard so far.
 * @property {import('./activity-model.js').ActivityEvent|null} next - The next event, or null when only the tail is left.
 * @property {{desk: string, state: string, detail?: string}[]} desks - Its desks' states.
 */

/**
 * A scenario in play.
 * @typedef {object} Scene
 * @property {import('./scenarios.js').Scenario} scenario - What plays.
 * @property {ReturnType<typeof createActivityModel>} model - Its activity model.
 * @property {number} next - Index of the next event to feed.
 * @property {number} reached - Scenario seconds fed so far (ahead of the clock by the lookahead).
 * @property {number|null} zero - Audio time of scenario time 0 on the room, once one is up.
 */

/**
 * @typedef {object} LabDeps
 * @property {(fn: (ac: AudioContext) => void, label: string, options: { onGiveUp: () => void }) => void} runOnContext - Runs `fn` on the shared
 *   context, waking it, or says it gave up.
 * @property {(fn: () => void) => () => void} onContextRebuilt - Hears the shared context being replaced.
 * @property {(ac: AudioContext) => AudioNode} audioSink - Where the room's mix goes.
 * @property {(options: import('./room.js').RoomOptions) => import('./room.js').Room} createRoom - Builds a room.
 * @property {typeof loadSamples} loadSamples - Loads a soundscape's recordings.
 * @property {(fn: () => void, ms: number) => () => void} every - Repeats `fn`; returns its stop.
 * @property {(fn: () => void, ms: number) => () => void} later - Runs `fn` once, later; returns its cancel.
 * @property {(source: string, error: unknown, detail?: object) => void} report - Reports a fault as usual.
 * @property {Pick<import('./live-mute.js').LiveMute, 'hold'|'release'> & Partial<Pick<import('./live-mute.js').LiveMute, 'onReleaseRequested'>>} mute - Mutes the live soundscape, and says when the user's sound choice wants it back.
 * @property {() => number} wallNow - Wall-clock ms.
 * @property {() => number} random - A number in [0, 1), for new seeds.
 */

/**
 * @typedef {object} Lab
 * @property {() => LabStatus} status - Where the lab stands.
 * @property {() => LabDesk[]} desks - The desks, in the order they were added.
 * @property {() => LabTraceEntry[]} trace - The trace, oldest first.
 * @property {() => void} clearTrace - Empty the trace.
 * @property {(choice: import('./soundscapes.js').SoundscapeChoice) => void} setSoundscape - Play this soundscape; the desks keep their states.
 * @property {(available: import('./soundscapes.js').SoundscapeChoice[]) => void} refresh - Look the soundscape up again after an extension reload.
 * @property {(options?: {parentId?: string}) => string} addDesk - Add a desk (a sub-thread of `parentId`); returns its id.
 * @property {(id: string) => void} removeDesk - Remove a desk and its sub-threads.
 * @property {() => void} reseed - Give every desk a new seed, keeping its state.
 * @property {(desk: string, state: string, detail?: string) => void} state - Put a desk in a state.
 * @property {(desk: string, kind: string, detail?: {ok: boolean, long: boolean}) => void} gesture - Offer a gesture.
 * @property {(desk: string, kind: string, detail?: string|{strain: number}) => void} signal - Send a signal.
 * @property {(desk: string, busyness: number, strain: number) => void} levels - Set a desk's levels.
 * @property {(desk: string, snapshot: {state: string, detail?: string, busyness: number, strain: number}) => void} restore - Take up a state silently.
 * @property {(purpose: import('juggler/soundscape').SoundPurpose, options: AuditionOptions) => void} audition - Play a purpose's sound, alone or in context.
 * @property {(volume: number) => void} setVolume - 0..1.
 * @property {(on: boolean) => void} setMuting - Whether the lab mutes the live soundscape while it plays.
 * @property {() => void} stop - Fade out, put every desk to rest and let the live soundscape be heard again.
 * @property {() => void} restart - Build a fresh room after the soundscape was switched off.
 * @property {(scenario: import('./scenarios.js').Scenario) => void} playScenario - Play a scenario on its own desks, ending one already playing.
 * @property {() => void} stopScenario - End the scenario playing, letting its desks go.
 * @property {() => void} skipScenario - Jump to the scenario's next event, or its end.
 * @property {() => ScenarioStatus|null} scenario - The scenario playing, if any.
 * @property {() => Record<import('./room.js').RoomTap, BusLevel>|null} meters - Each bus's level just now
 *   (every desk's bus summed, as it enters the room; the mix after the limiter), or null with no room up.
 * @property {(fn: (entry: LabTraceEntry) => void) => () => void} onTrace - Hears each trace line.
 * @property {(fn: () => void) => () => void} onChange - Hears the status or the desks change.
 * @property {() => void} dispose - Stop and let everything go.
 */

/** @returns {Omit<LabDeps, 'mute'>} The browser's own, but for the mute, which is made only when wanted. */
function browserDeps() {
  return {
    runOnContext,
    onContextRebuilt,
    audioSink: (ac) => audioSink(ac),
    createRoom,
    loadSamples,
    every: (fn, ms) => {
      const id = setInterval(fn, ms);
      return () => clearInterval(id);
    },
    later: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    report: (source, error, detail) => reportFault(source, error, detail),
    wallNow: () => Date.now(),
    random: Math.random,
  };
}

/** Whether a soundscape plays a gesture, by its `MANIFEST.gestures` (the room's own rule). */
export const declaresGesture = declares;

/**
 * The lab's Check: the kit's `checkSoundscape`, the rules the host holds every
 * soundscape to, run with the host's own seeded streams, so it hears what the
 * conformance suites and the live soundscape hear.
 * @param {typeof import('juggler/soundscape').default} SoundscapeClass - The soundscape.
 * @param {{ onProgress?: (done: number, total: number) => void }} [options] - Hears each rule finish.
 * @returns {Promise<import('../../../sdk/soundscape-kit.js').SoundscapeCheck>} What it found.
 */
export function checkLabSoundscape(SoundscapeClass, { onProgress } = {}) {
  return checkSoundscape(SoundscapeClass, { rng: (seed) => makeRng(seed), onProgress });
}

/** Seconds a render runs past the end of its situation, for the last tails. */
const RENDER_TAIL = 3;
/** Seconds of the situation fed to the room per step: the live pump's rhythm. */
const RENDER_STEP = 0.1;

/**
 * Render a situation offline, as the lab plays it: its events through a fresh
 * activity model into a room on an `OfflineAudioContext`, at full volume, its
 * waits called as an alert would call them, its desks let go at its end.
 * @param {typeof import('juggler/soundscape').default} SoundscapeClass - The soundscape.
 * @param {import('./scenarios.js').Scenario} scenario - The situation.
 * @param {{ sampleRate?: number }} [options] - The rate to render at (44.1 kHz by default).
 * @returns {Promise<{ buffer: AudioBuffer, faults: string[] }>} The stereo render, and what the soundscape threw.
 */
export async function renderScenario(SoundscapeClass, scenario, { sampleRate = 44100 } = {}) {
  const seconds = scenario.length + RENDER_TAIL;
  const ctx = new window.OfflineAudioContext(2, Math.ceil(sampleRate * seconds), sampleRate);
  const samples = await loadSamples(SoundscapeClass, ctx, { log: () => {} });
  /** @type {string[]} */
  const faults = [];
  const room = createRoom({
    ctx, soundscape: new SoundscapeClass(), soundscapeId: 'render', seed: 'lab', volume: 1, samples,
    acquire: () => () => {},
    report: (source, error, detail) => {
      const call = /** @type {{call?: string}|undefined} */ (detail)?.call;
      faults.push(`${call ? `${call}: ` : ''}${extractErrorMessage(error)}`);
    },
  });
  for (const desk of scenario.desks) room.addDesk(desk.id, { ...(desk.parentId ? { parentId: desk.parentId } : {}), depth: desk.depth ?? 0 });
  room.arrange([]);
  const model = createActivityModel();
  let next = 0;
  const { events } = scenario;
  for (let ev = events[0]; ev && ev.t <= 0; ev = events[++next]) {
    model.advance(ev.t);
    model.apply(ev);
  }
  model.advance(0);
  const zero = LATENCY;
  room.restore(model.snapshot(), zero);
  /** @param {import('./activity-model.js').ActivityOutput[]} outs */
  const play = (outs) => {
    for (const out of outs) {
      room.advance(zero + out.t);
      room.apply(out, zero + out.t);
    }
  };
  for (let reached = RENDER_STEP; reached < scenario.length + RENDER_STEP; reached += RENDER_STEP) {
    const horizon = Math.min(reached, scenario.length);
    for (let ev = events[next]; ev && ev.t <= horizon; ev = events[++next]) {
      play(model.advance(ev.t));
      play(model.apply(ev));
      if (ev.e === 'waiting') play([{ type: 'signal', desk: ev.desk, t: ev.t, kind: 'call', detail: ev.kind }]);
    }
    play(model.advance(horizon));
    room.advance(zero + horizon + LOOKAHEAD);
  }
  const end = zero + scenario.length;
  for (const desk of [...scenario.desks].reverse()) room.removeDesk(desk.id, end);
  room.advance(seconds);
  const buffer = await ctx.startRendering();
  room.dispose();
  return { buffer, faults };
}

/** Sample rate of the silence probe's renders: enough to hear anything a soundscape plays. */
const PROBE_RATE = 8000;
/** Seconds a gesture or signal is listened for. */
const PROBE_EVENT = 4;
/** Below this peak, in dBFS, a purpose's render counts as silent. */
const PROBE_QUIET = -50;
/** The strain `frustrated` is probed at, as an audition plays it by default. */
const PROBE_STRAIN = 2.5;
/** @type {WeakMap<object, Promise<Set<string>>>} Each soundscape class's silent purposes. */
const probes = new WeakMap();

/**
 * The purposes a soundscape makes no sound for, played alone as the lab
 * auditions them: a state for longer than the liveness rule lets a running
 * one stay silent, a gesture or signal for a few seconds. A gesture it does
 * not declare is left out (the room never offers it); so is a purpose whose
 * render threw (a fault is for Check and the fault list to show). Rendered
 * once per class, side by side, offline.
 * @param {typeof import('juggler/soundscape').default} SoundscapeClass - The soundscape.
 * @returns {Promise<Set<string>>} The silent purposes' ids.
 */
export function silentPurposes(SoundscapeClass) {
  let probe = probes.get(SoundscapeClass);
  if (!probe) {
    const declared = SoundscapeClass.MANIFEST?.gestures;
    const purposes = SOUND_PURPOSES.filter((p) => p.type !== 'gesture' || declares(declared, p.kind));
    probe = Promise.all(purposes.map((p) => purposeHeard(SoundscapeClass, p).catch(() => true)))
      .then((heard) => new Set(purposes.filter((_, i) => !heard[i]).map((p) => p.id)));
    probes.set(SoundscapeClass, probe);
  }
  return probe;
}

/**
 * Render one purpose alone on a fresh desk, as {@link Lab.audition} plays it.
 * @param {typeof import('juggler/soundscape').default} SoundscapeClass - The soundscape.
 * @param {import('juggler/soundscape').SoundPurpose} purpose - The purpose.
 * @returns {Promise<boolean>} Whether anything was heard (true when the render threw).
 */
async function purposeHeard(SoundscapeClass, purpose) {
  const seconds = purpose.type !== 'state' ? PROBE_EVENT : (purpose.kind === 'stalled' ? STALLED_GAP : LIVENESS_GAP) + 1;
  const ctx = new window.OfflineAudioContext(1, Math.ceil(PROBE_RATE * seconds), PROBE_RATE);
  const samples = await loadSamples(SoundscapeClass, ctx, { log: () => {} });
  let threw = false;
  const room = createRoom({
    ctx, soundscape: new SoundscapeClass(), soundscapeId: 'probe', seed: 'lab', volume: 1, samples,
    acquire: () => () => {},
    report: () => { threw = true; },
  });
  const desk = 'probe';
  room.addDesk(desk, { depth: 0 });
  room.arrange([]);
  const at = LATENCY;
  const detail = /** @type {any} */ (purpose.detail);
  if (purpose.type === 'state') {
    room.apply({ type: 'state', desk, t: at, state: purpose.kind, prev: 'idle', ...(typeof detail === 'string' ? { detail } : {}) }, at);
  } else if (purpose.type === 'gesture') {
    room.apply({ type: 'gesture', desk, t: at, kind: purpose.kind, ...(detail ? { detail } : {}) }, at, { audition: true });
  } else {
    if (purpose.kind === 'answered') room.restore([{ desk, state: 'waiting', detail: 'question', busyness: 0, strain: 0 }], 0);
    const det = purpose.kind === 'frustrated' ? { strain: PROBE_STRAIN } : detail;
    room.apply({ type: 'signal', desk, t: at, kind: purpose.kind, ...(det === undefined ? {} : { detail: det }) }, at);
  }
  for (let t = RENDER_STEP; t < seconds + RENDER_STEP; t += RENDER_STEP) room.advance(t + LOOKAHEAD);
  const data = (await ctx.startRendering()).getChannelData(0);
  room.dispose();
  if (threw) return true;
  const floor = 10 ** (PROBE_QUIET / 20);
  for (let i = 0; i < data.length; i++) if (Math.abs(data[i] ?? 0) > floor) return true;
  return false;
}

/**
 * A render as a WAV file: 16-bit PCM, every channel interleaved.
 * @param {AudioBuffer} buffer - The audio.
 * @returns {Blob} The file.
 */
export function wavFile(buffer) {
  const channels = buffer.numberOfChannels;
  const frames = buffer.length;
  const data = frames * channels * 2;
  const view = new DataView(new ArrayBuffer(44 + data));
  const text = (/** @type {number} */ at, /** @type {string} */ s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + data, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, data, true);
  const chans = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c));
  let at = 44;
  for (let i = 0; i < frames; i++) {
    for (const ch of chans) {
      const x = Math.max(-1, Math.min(1, ch[i] ?? 0));
      view.setInt16(at, x < 0 ? x * 0x8000 : x * 0x7fff, true);
      at += 2;
    }
  }
  return new Blob([view], { type: 'audio/wav' });
}

/**
 * Make a lab.
 * @param {Partial<LabDeps>} [deps] - Overrides of the browser's own, for tests.
 * @returns {Lab} The lab.
 */
export function createLab(deps = {}) {
  /** @type {LabDeps} */
  const d = { ...browserDeps(), mute: deps.mute ?? liveMute(), ...deps };

  /** @type {import('./soundscapes.js').SoundscapeChoice|null} */
  let choice = null;
  /** @type {Map<string, LabDesk>} */
  const desks = new Map();
  let deskCount = 0;
  /** @type {LabRoom|null} */
  let live = null;
  /** Whether the lab is playing: a room is up, or one is being built. */
  let playing = false;
  /** @type {((live: LabRoom) => void)[]} What waits for the room being built. */
  let waiting = [];
  /** Counts builds begun, so a recordings load a newer build overtook is dropped. */
  let building = 0;
  /** Audio time of trace time 0, fixed when the first room is built. */
  let t0 = /** @type {number|null} */ (null);
  /** The last audio time handed to the room: never go back before it. */
  let lastWhen = 0;
  let volume = 0.8;
  let muting = true;
  /** @type {LabFault[]} */
  let faults = [];
  /** @type {LabStatus['recordings']} */
  let recordings = [];
  /** @type {number|null} */
  let reloadedAt = null;
  /** @type {LabTraceEntry[]} */
  let lines = [];
  /** @type {Scene|null} */
  let scene = null;
  /** @type {Set<() => void>} */
  const cancels = new Set();
  /** @type {Set<(entry: LabTraceEntry) => void>} */
  const traceFns = new Set();
  /** @type {Set<() => void>} */
  const changeFns = new Set();
  /** @type {(() => void)|null} */
  let stopPump = null;
  /** @type {(() => void)|null} Says the lab's audition has ended. */
  let endMine = null;
  let disposed = false;

  const changed = () => {
    for (const fn of [...changeFns]) {
      try {
        fn();
      } catch (err) {
        d.report('soundscape-lab', err);
      }
    }
  };

  /**
   * Add a trace line.
   * @param {Omit<LabTraceEntry, 'at'> & {t?: number}} entry - The line, with its audio time.
   */
  const trace = (entry) => {
    const { t, ...rest } = entry;
    const line = /** @type {LabTraceEntry} */ ({ ...rest, at: t0 === null || t === undefined ? 0 : Math.max(0, t - t0) });
    lines.push(line);
    if (lines.length > TRACE_LIMIT) lines = lines.slice(-TRACE_LIMIT);
    for (const fn of [...traceFns]) {
      try {
        fn(line);
      } catch (err) {
        d.report('soundscape-lab', err);
      }
    }
  };

  /**
   * The next audio time to play at: just ahead of the clock, never before the last.
   * @param {LabRoom} l - The room.
   * @param {number} [after] - Seconds after that.
   * @returns {number} Audio time.
   */
  const nextWhen = (l, after = 0) => {
    lastWhen = Math.max(l.ac.currentTime + LATENCY, lastWhen) + after;
    return lastWhen;
  };

  /**
   * Run `fn` once a room is up, building one if needed.
   * @param {(l: LabRoom) => void} fn - What to do with it.
   */
  const withRoom = (fn) => {
    if (disposed || !choice) return;
    if (live) {
      if (!live.room.disabled) fn(live);
      return;
    }
    waiting.push(fn);
    if (playing) return;
    playing = true;
    // The window's one audition: the settings Preview stops before the mute is taken.
    endMine = beginAudition('lab', () => lab.stop());
    if (muting) d.mute.hold();
    stopPump = d.every(pump, PUMP_MS);
    wake();
    changed();
  };

  /** Build on the shared context once it runs; stop if it never will. */
  const wake = () => {
    const gen = building;
    d.runOnContext(build, 'soundscape lab', {
      onGiveUp: () => {
        if (!playing || live || gen !== building) return;
        trace({ cls: 'fault', kind: 'audio', detail: 'audio could not be started', from: 'lab' });
        lab.stop();
      },
    });
  };

  /**
   * Build a room on `ac` once the soundscape's context is prepared and its recordings have loaded.
   * @param {AudioContext} ac - The context.
   */
  const build = (ac) => {
    const wanted = choice;
    if (!playing || live || !wanted) return;
    const gen = ++building;
    if (!needsLoading(wanted.SoundscapeClass)) {
      start(ac, wanted, NO_SAMPLES);
      return;
    }
    d.loadSamples(wanted.SoundscapeClass, ac, {
      // A file that did not load is shown, so an author knows which take they hear.
      log: ({ slot, url, error }) => {
        if (gen !== building) return;
        noteFault(`soundscape:${wanted.key}`, error, { call: slot === 'prepare' ? 'prepare' : `recording "${slot}" (${url})` });
        d.report(`soundscape:${wanted.key}`, error);
      },
    }).then((samples) => {
      if (gen === building && playing && !live && ac.state !== 'closed' && choice && sameSoundscape(choice, wanted)) start(ac, wanted, samples);
    }, (err) => {
      if (gen !== building || !playing) return;
      noteFault(`soundscape:${wanted.key}`, err, { call: 'loadSamples' });
      d.report(`soundscape:${wanted.key}`, err);
      lab.stop();
    });
  };

  /**
   * Build the room itself and give every desk its state, silently.
   * @param {AudioContext} ac - The context.
   * @param {import('./soundscapes.js').SoundscapeChoice} wanted - The soundscape.
   * @param {import('juggler/soundscape').SampleBank} samples - Its recordings.
   */
  const start = (ac, wanted, samples) => {
    /** @type {import('juggler/soundscape').default} */
    let soundscape;
    try {
      soundscape = new wanted.SoundscapeClass();
    } catch (err) {
      // Nothing can play until it is fixed and reloaded, or another is chosen.
      noteFault(`soundscape:${wanted.key}`, err, { call: 'constructor' });
      d.report(`soundscape:${wanted.key}`, err);
      lab.stop();
      return;
    }
    t0 ??= ac.currentTime;
    lastWhen = Math.max(lastWhen, ac.currentTime);
    const meters = /** @type {Record<import('./room.js').RoomTap, AnalyserNode>} */ (Object.fromEntries(TAPS.map((tap) => {
      const a = ac.createAnalyser();
      a.fftSize = METER_WINDOW;
      return [tap, a];
    })));
    /** @type {import('./room.js').Room} */
    let room;
    try {
      room = d.createRoom({
        ctx: ac, soundscape, soundscapeId: wanted.key, output: d.audioSink(ac), seed: 'lab', volume, samples, taps: meters,
        onLog: (entry) => {
          const e = /** @type {Record<string, unknown>} */ (entry);
          const from = e.from === 'soundscape' ? 'soundscape' : 'room';
          trace(/** @type {any} */ ({ ...e, cls: typeof e.cls === 'string' ? e.cls : 'log', from }));
        },
        report: (source, error, detail) => {
          noteFault(source, error, detail);
          d.report(source, error, detail);
        },
      });
    } catch (err) {
      noteFault(`soundscape:${wanted.key}`, err, { call: 'createRoom' });
      d.report(`soundscape:${wanted.key}`, err);
      lab.stop();
      return;
    }
    const l = { ac, room, key: wanted.key, SoundscapeClass: wanted.SoundscapeClass, meters };
    live = l;
    recordings = Object.keys(wanted.SoundscapeClass.SAMPLES ?? {}).map((slot) => ({ slot, loaded: samples.has(slot) }));
    for (const r of recordings) {
      trace({ t: ac.currentTime, cls: 'recording', kind: r.slot, detail: r.loaded ? 'recording' : 'synthesised stand-in', from: 'lab' });
    }
    for (const desk of desks.values()) room.addDesk(desk.id, deskOptions(desk));
    room.arrange([]);
    const when = nextWhen(l);
    const snapshot = [...desks.values()].map((desk) => ({
      desk: desk.id, state: desk.state, busyness: desk.busyness, strain: desk.strain, ...(desk.detail ? { detail: desk.detail } : {}),
    }));
    room.restore(snapshot, when);
    for (const s of snapshot) if (s.state !== 'idle') trace({ t: when, cls: 'restore', desk: s.desk, kind: s.state, from: 'lab' });
    if (scene) seatScene(l, scene, when);
    const queued = waiting;
    waiting = [];
    for (const fn of queued) if (!room.disabled) fn(l);
    changed();
  };

  /**
   * Keep a fault for the lab to show.
   * @param {string} source - Who reported it.
   * @param {unknown} error - What was thrown.
   * @param {object} [detail] - The call that threw.
   */
  const noteFault = (source, error, detail) => {
    const err = error instanceof Error ? error : new Error(extractErrorMessage(error));
    const call = /** @type {{call?: string}|undefined} */ (detail)?.call;
    const at = t0 === null || !live ? 0 : Math.max(0, live.ac.currentTime - t0);
    faults = [...faults, { at, source, message: err.message, ...(err.stack ? { stack: err.stack } : {}), ...(call ? { call } : {}) }];
    trace({ cls: 'fault', kind: source, detail: err.message, from: 'lab', ...(live ? { t: live.ac.currentTime } : {}) });
    changed();
  };

  /**
   * @param {LabDesk} desk
   * @returns {{parentId?: string, depth: number}} What the room needs to know of it.
   */
  const deskOptions = (desk) => ({ ...(desk.parentId ? { parentId: desk.parentId } : {}), depth: desk.depth });

  /** Schedule the scenario and the soundscape ahead of the clock. */
  const pump = () => {
    if (!live) return;
    if (scene) pumpScene(live, scene);
    live.room.advance(live.ac.currentTime + LOOKAHEAD);
  };

  /**
   * Put a scenario's desks in the room and take up their states silently:
   * where the scenario starts (its events at or before 0), or where it had
   * got to on the room this one replaces.
   * @param {LabRoom} l - The room.
   * @param {Scene} s - The scenario.
   * @param {number} when - Audio time.
   */
  const seatScene = (l, s, when) => {
    for (const desk of s.scenario.desks) {
      l.room.addDesk(desk.id, { ...(desk.parentId ? { parentId: desk.parentId } : {}), depth: desk.depth ?? 0 });
    }
    const snapshot = s.model.snapshot();
    l.room.restore(snapshot, when);
    for (const snap of snapshot) if (snap.state !== 'idle') trace({ t: when, cls: 'restore', desk: snap.desk, kind: snap.state, from: 'lab' });
    s.zero = when - s.reached;
  };

  /**
   * Feed the scenario's events through its model up to the lookahead, and
   * play what comes out.
   * @param {LabRoom} l - The room.
   * @param {Scene} s - The scenario.
   */
  const pumpScene = (l, s) => {
    const zero = s.zero;
    if (zero === null || l.room.disabled) return;
    const horizon = l.ac.currentTime + LOOKAHEAD - zero;
    /** @param {import('./activity-model.js').ActivityOutput[]} outs */
    const play = (outs) => {
      for (const out of outs) {
        const when = zero + out.t;
        l.room.advance(when);
        l.room.apply(out, when);
        if (out.type === 'state') trace({ t: when, cls: 'state', desk: out.desk, kind: out.state, ...(out.detail ? { detail: out.detail } : {}), why: `from ${out.prev}`, from: 'lab' });
      }
    };
    const { events } = s.scenario;
    for (let ev = events[s.next]; ev && ev.t <= horizon; ev = events[++s.next]) {
      play(s.model.advance(ev.t));
      play(s.model.apply(ev));
      // Nobody is looking at a scenario's desk, so its wait is called, as an alert would call it.
      if (ev.e === 'waiting') play([{ type: 'signal', desk: ev.desk, t: ev.t, kind: 'call', detail: ev.kind }]);
    }
    s.reached = Math.max(s.reached, horizon);
    play(s.model.advance(s.reached));
    if (s.reached >= s.scenario.length && scene === s) endScene(l.ac.currentTime + LOOKAHEAD);
  };

  /**
   * Let the scenario's desks go.
   * @param {number} [when] - Audio time.
   */
  const endScene = (when) => {
    const s = scene;
    if (!s) return;
    scene = null;
    if (live) {
      const at = when ?? nextWhen(live);
      for (const desk of [...s.scenario.desks].reverse()) live.room.removeDesk(desk.id, at);
      trace({ t: at, cls: 'scenario', kind: s.scenario.id, detail: 'ended', from: 'lab' });
    }
    changed();
  };

  /**
   * Fade the room out and let it go.
   * @param {LabRoom} l - The room.
   * @param {number} [seconds] - How long the fade takes.
   */
  const fade = (l, seconds = FADE) => {
    l.room.fadeOut(l.ac.currentTime, seconds);
    d.later(() => l.room.dispose(), (seconds + 0.2) * 1000);
  };

  /**
   * Replace the room with one on the current soundscape, keeping every desk's
   * state. With a room still being built for the soundscape before, that build
   * is dropped and one for this soundscape starts.
   */
  const rebuild = () => {
    const was = live;
    if (!was) {
      if (!playing) return;
      building++;
      wake();
      return;
    }
    live = null;
    building++;
    fade(was, 0.15);
    const ac = was.ac;
    if (ac.state === 'closed') wake();
    else build(ac);
  };

  /**
   * @param {string} id
   * @returns {LabDesk} The desk, which must exist.
   */
  const deskOf = (id) => {
    const desk = desks.get(id);
    if (!desk) throw new Error(`no lab desk "${id}"`);
    return desk;
  };

  /**
   * Put a desk in a state at `when`.
   * @param {LabRoom} l - The room.
   * @param {LabDesk} desk - The desk.
   * @param {string} state - The state.
   * @param {string|undefined} detail - Its detail.
   * @param {number} when - Audio time.
   */
  const applyState = (l, desk, state, detail, when) => {
    const prev = desk.state;
    desk.state = state;
    if (detail) desk.detail = detail;
    else delete desk.detail;
    l.room.apply({ type: 'state', desk: desk.id, t: when, state, prev, ...(detail ? { detail } : {}) }, when);
    trace({ t: when, cls: 'state', desk: desk.id, kind: state, ...(detail ? { detail } : {}), why: `from ${prev}`, from: 'lab' });
  };

  /**
   * Set a desk's levels at `when`.
   * @param {LabRoom} l - The room.
   * @param {LabDesk} desk - The desk.
   * @param {number} busyness - 0..1.
   * @param {number} strain - 0 or more.
   * @param {number} when - Audio time.
   */
  const applyLevels = (l, desk, busyness, strain, when) => {
    desk.busyness = Math.max(0, Math.min(1, busyness));
    desk.strain = Math.max(0, strain);
    l.room.apply({ type: 'levels', desk: desk.id, t: when, busyness: desk.busyness, strain: desk.strain }, when);
  };

  /**
   * Offer a gesture at `when`, saying why when the soundscape never plays it.
   * @param {LabRoom} l - The room.
   * @param {LabDesk} desk - The desk.
   * @param {string} kind - The gesture.
   * @param {{ok: boolean, long: boolean}|undefined} detail - What it carried.
   * @param {number} when - Audio time.
   * @param {boolean} [audition] - Asked for by name: outside the room's gesture budget.
   */
  const applyGesture = (l, desk, kind, detail, when, audition = false) => {
    const declared = choice?.SoundscapeClass.MANIFEST?.gestures;
    if (!declaresGesture(declared, kind)) {
      trace({ t: when, cls: 'gesture', desk: desk.id, kind, played: false, why: 'not declared', from: 'lab' });
      return;
    }
    l.room.apply({ type: 'gesture', desk: desk.id, t: when, kind, ...(detail ? { detail } : {}) }, when, { audition });
  };

  /**
   * Send a signal at `when`; the room traces it.
   * @param {LabRoom} l - The room.
   * @param {LabDesk} desk - The desk.
   * @param {string} kind - The signal.
   * @param {string|{strain: number}|undefined} detail - What it carried.
   * @param {number} when - Audio time.
   */
  const applySignal = (l, desk, kind, detail, when) => {
    l.room.apply({ type: 'signal', desk: desk.id, t: when, kind, ...(detail === undefined ? {} : { detail }) }, when);
  };

  /**
   * Play one purpose on a desk now.
   * @param {LabRoom} l - The room.
   * @param {import('juggler/soundscape').SoundPurpose} purpose - What to play.
   * @param {LabDesk} desk - Where.
   * @param {number} [strain] - For `frustrated`.
   */
  const play = (l, purpose, desk, strain) => {
    const detail = /** @type {any} */ (purpose.detail);
    if (purpose.type === 'state') {
      const det = typeof detail === 'string' ? detail : undefined;
      // Already there: go to rest first, so the state's entry is heard again.
      if (desk.state === purpose.kind && desk.detail === det) applyState(l, desk, 'idle', undefined, nextWhen(l));
      applyState(l, desk, purpose.kind, det, nextWhen(l, desk.state === 'idle' ? 0.05 : 0));
    } else if (purpose.type === 'gesture') {
      applyGesture(l, desk, purpose.kind, detail, nextWhen(l), true);
    } else {
      const det = purpose.kind === 'frustrated' ? { strain: strain ?? detail?.strain ?? 2.5 } : detail;
      // Each audition is heard as the first time round: the desk is calmed
      // first, so a soundscape that plays it once per bout (Quiet) plays it again.
      if (purpose.kind === 'frustrated') applyLevels(l, desk, desk.busyness, 0, nextWhen(l));
      // An answer is heard against the wait it ends: the desk takes one up silently first.
      if (purpose.kind === 'answered' && desk.state !== 'waiting') {
        const when = nextWhen(l);
        Object.assign(desk, { state: 'waiting', detail: 'question' });
        l.room.restore([{ desk: desk.id, state: 'waiting', detail: 'question', busyness: desk.busyness, strain: desk.strain }], when);
        trace({ t: when, cls: 'restore', desk: desk.id, kind: 'waiting', detail: 'question', from: 'lab' });
      }
      applySignal(l, desk, purpose.kind, det, nextWhen(l));
    }
  };

  /** Cancel anything waiting to play. */
  const cancelPending = () => {
    for (const cancel of cancels) cancel();
    cancels.clear();
  };

  /**
   * Add a desk to the lab (and the room, when one is up).
   * @param {string} id
   * @param {string|undefined} parentId
   * @param {number} depth
   * @returns {LabDesk} The desk.
   */
  const putDesk = (id, parentId, depth) => {
    /** @type {LabDesk} */
    const desk = { id, depth, state: 'idle', busyness: 0, strain: 0, ...(parentId ? { parentId } : {}) };
    desks.set(id, desk);
    live?.room.addDesk(id, deskOptions(desk));
    return desk;
  };

  /** @type {Lab} */
  const lab = {
    status() {
      return { soundscape: choice, playing, disabled: !!live?.room.disabled, faults, reloadedAt, muting, recordings };
    },

    desks() {
      return [...desks.values()].map((desk) => ({ ...desk }));
    },

    trace() {
      return [...lines];
    },

    clearTrace() {
      lines = [];
      changed();
    },

    setSoundscape(next) {
      if (choice && sameSoundscape(next, choice)) return;
      choice = next;
      faults = [];
      recordings = [];
      reloadedAt = null;
      rebuild();
      changed();
    },

    refresh(available) {
      if (!choice) return;
      const key = choice.key;
      const next = available.find((c) => c.key === key);
      if (!next) {
        // Its extension was disabled or removed: nothing of it may go on playing.
        lab.stop();
        choice = null;
        faults = [];
        recordings = [];
        reloadedAt = null;
        changed();
        return;
      }
      if (sameSoundscape(next, choice)) return;
      choice = next;
      faults = [];
      recordings = [];
      reloadedAt = d.wallNow();
      rebuild();
      changed();
    },

    addDesk({ parentId } = {}) {
      const parent = parentId ? deskOf(parentId) : null;
      let id;
      if (parent) {
        let n = 1;
        while (desks.has(`${parent.id}/${n}`)) n++;
        id = `${parent.id}/${n}`;
      } else {
        do id = `lab-${++deskCount}`; while (desks.has(id));
      }
      putDesk(id, parent?.id, parent ? parent.depth + 1 : 0);
      changed();
      return id;
    },

    removeDesk(id) {
      const gone = [...desks.keys()].filter((k) => k === id || k.startsWith(`${id}/`));
      for (const k of gone) {
        desks.delete(k);
        if (live) live.room.removeDesk(k, nextWhen(live));
      }
      changed();
    },

    reseed() {
      /** @type {Map<string, string>} */
      const renamed = new Map();
      const old = [...desks.values()];
      for (const desk of old) {
        const parent = desk.parentId ? renamed.get(desk.parentId) : undefined;
        const tail = desk.parentId ? desk.id.slice(desk.parentId.length) : '';
        renamed.set(desk.id, parent ? `${parent}${tail}` : `lab-${Math.floor(d.random() * 36 ** 4).toString(36)}`);
      }
      desks.clear();
      const when = live ? nextWhen(live) : 0;
      for (const desk of old) {
        live?.room.removeDesk(desk.id, when);
        const id = /** @type {string} */ (renamed.get(desk.id));
        const next = { ...desk, id, ...(desk.parentId ? { parentId: renamed.get(desk.parentId) } : {}) };
        desks.set(id, next);
        live?.room.addDesk(id, deskOptions(next));
      }
      if (live) {
        live.room.restore([...desks.values()].map((desk) => ({
          desk: desk.id, state: desk.state, busyness: desk.busyness, strain: desk.strain, ...(desk.detail ? { detail: desk.detail } : {}),
        })), when);
      }
      changed();
    },

    state(id, state, detail) {
      const desk = deskOf(id);
      withRoom((l) => applyState(l, desk, state, detail, nextWhen(l)));
    },

    gesture(id, kind, detail) {
      const desk = deskOf(id);
      withRoom((l) => applyGesture(l, desk, kind, detail, nextWhen(l)));
    },

    signal(id, kind, detail) {
      const desk = deskOf(id);
      withRoom((l) => applySignal(l, desk, kind, detail, nextWhen(l)));
    },

    levels(id, busyness, strain) {
      const desk = deskOf(id);
      if (!playing) {
        desk.busyness = Math.max(0, Math.min(1, busyness));
        desk.strain = Math.max(0, strain);
        changed();
        return;
      }
      withRoom((l) => {
        applyLevels(l, desk, busyness, strain, nextWhen(l));
        changed();
      });
    },

    restore(id, snapshot) {
      const desk = deskOf(id);
      withRoom((l) => {
        Object.assign(desk, { state: snapshot.state, busyness: snapshot.busyness, strain: snapshot.strain });
        if (snapshot.detail) desk.detail = snapshot.detail;
        else delete desk.detail;
        const when = nextWhen(l);
        l.room.restore([{ desk: id, ...snapshot }], when);
        trace({ t: when, cls: 'restore', desk: id, kind: snapshot.state, from: 'lab' });
        changed();
      });
    },

    audition(purpose, options) {
      const target = deskOf(options.desk);
      cancelPending();
      withRoom((l) => {
        let setUp = false;
        if (options.inContext) {
          const others = () => [...desks.values()].filter((desk) => desk !== target);
          while (others().length < 2) putDesk(`lab-${++deskCount}`, undefined, 0);
          others().forEach((desk, i) => {
            if (desk.state !== 'idle') return;
            const when = nextWhen(l);
            applyState(l, desk, CONTEXT_STATES[i % CONTEXT_STATES.length] ?? 'writing', undefined, when);
            applyLevels(l, desk, CONTEXT_BUSYNESS, desk.strain, when);
            setUp = true;
          });
          if (purpose.type !== 'state' && target.state === 'idle') {
            applyState(l, target, 'writing', undefined, nextWhen(l));
            setUp = true;
          }
        } else {
          for (const desk of desks.values()) {
            if (desk === target && purpose.type === 'state') continue;
            if (desk.state !== 'idle') applyState(l, desk, 'idle', undefined, nextWhen(l));
          }
        }
        changed();
        if (!setUp) {
          play(l, purpose, target, options.strain);
          return;
        }
        // Let the room be heard working first.
        const cancel = d.later(() => {
          cancels.delete(cancel);
          if (live === l && desks.get(target.id) === target) play(l, purpose, target, options.strain);
        }, LEAD_IN_MS);
        cancels.add(cancel);
      });
    },

    setVolume(v) {
      volume = Math.max(0, Math.min(1, v));
      if (live) live.room.setVolume(volume, live.ac.currentTime);
    },

    setMuting(on) {
      if (muting === on) return;
      muting = on;
      if (!on) d.mute.release();
      else if (playing) d.mute.hold();
      changed();
    },

    stop() {
      cancelPending();
      scene = null;
      if (live) fade(live);
      live = null;
      building++;
      waiting = [];
      stopPump?.();
      stopPump = null;
      for (const desk of desks.values()) {
        desk.state = 'idle';
        delete desk.detail;
      }
      if (playing) {
        playing = false;
        endMine?.();
        endMine = null;
        d.mute.release();
      }
      changed();
    },

    restart() {
      const wasPlaying = playing;
      lab.stop();
      faults = [];
      if (wasPlaying) withRoom(() => {});
      changed();
    },

    playScenario(scenario) {
      endScene();
      const model = createActivityModel();
      // What is under way before it starts is taken up, not heard.
      let next = 0;
      for (let ev = scenario.events[0]; ev && ev.t <= 0; ev = scenario.events[++next]) {
        model.advance(ev.t);
        model.apply(ev);
      }
      model.advance(0);
      /** @type {Scene} */
      const s = { scenario, model, next, reached: 0, zero: null };
      scene = s;
      trace({ cls: 'scenario', kind: scenario.id, detail: 'started', from: 'lab', ...(live ? { t: live.ac.currentTime } : {}) });
      changed();
      withRoom((l) => {
        if (scene !== s) return;
        // A room built for it has seated it already.
        if (s.zero === null) seatScene(l, s, nextWhen(l));
        pumpScene(l, s);
        changed();
      });
    },

    stopScenario() {
      endScene();
    },

    skipScenario() {
      const s = scene;
      if (!s || !live || s.zero === null) return;
      const horizon = live.ac.currentTime + LOOKAHEAD - s.zero;
      const target = nextScenarioEvent(s.scenario, s.reached)?.t ?? s.scenario.length;
      if (target > horizon) s.zero -= target - horizon;
      pump();
      changed();
    },

    scenario() {
      const s = scene;
      if (!s) return null;
      const elapsed = live && s.zero !== null ? Math.max(0, Math.min(s.scenario.length, live.ac.currentTime - s.zero)) : 0;
      const names = new Set(s.scenario.desks.map((desk) => desk.id));
      const states = s.model.snapshot().filter((snap) => names.has(snap.desk));
      return {
        scenario: s.scenario,
        elapsed,
        next: nextScenarioEvent(s.scenario, elapsed) ?? null,
        desks: s.scenario.desks.map((desk) => {
          const snap = states.find((x) => x.desk === desk.id);
          return { desk: desk.id, state: snap?.state ?? 'idle', ...(snap?.detail ? { detail: snap.detail } : {}) };
        }),
      };
    },

    meters() {
      if (!live) return null;
      const buf = new Float32Array(METER_WINDOW);
      const db = (/** @type {number} */ x) => 20 * Math.log10(x + 1e-10);
      return /** @type {Record<import('./room.js').RoomTap, BusLevel>} */ (Object.fromEntries(TAPS.map((tap) => {
        live?.meters[tap].getFloatTimeDomainData(buf);
        let peak = 0;
        let sq = 0;
        for (const x of buf) {
          peak = Math.max(peak, Math.abs(x));
          sq += x * x;
        }
        return [tap, { peak: db(peak), rms: db(Math.sqrt(sq / buf.length)) }];
      })));
    },

    onTrace(fn) {
      traceFns.add(fn);
      return () => { traceFns.delete(fn); };
    },

    onChange(fn) {
      changeFns.add(fn);
      return () => { changeFns.delete(fn); };
    },

    dispose() {
      if (disposed) return;
      lab.stop();
      disposed = true;
      offRebuilt();
      offReleaseRequested?.();
      traceFns.clear();
      changeFns.clear();
    },
  };

  const offRebuilt = d.onContextRebuilt(() => {
    // The old context is gone with everything on it; build again on the next one.
    const was = live;
    if (!was) return;
    live = null;
    building++;
    was.room.dispose();
    lastWhen = 0;
    t0 = null;
    wake();
  });

  const offReleaseRequested = d.mute.onReleaseRequested?.(() => lab.stop());

  putDesk(`lab-${++deskCount}`, undefined, 0);
  return lab;
}

/** @type {Lab|null} */
let windowLab = null;
/** How many pins show this window's lab. */
let attached = 0;
/** Milliseconds a sound heard from outside the lab (Settings) is given before the lab stops. */
const ONCE_MS = 5000;
/** @type {ReturnType<typeof setTimeout>|null} */
let onceTimer = null;
/** The machine pref that remembers the lab's tab. */
const TAB_PREF = 'juggler-soundscape-lab-tab';

/** @typedef {'explore'|'build'} LabTab */

/** @returns {LabTab} The lab's tab as last chosen on this machine: Explore unless Build was. */
export function labTab() {
  return cachedMachinePref(TAB_PREF, 'explore') === 'build' ? 'build' : 'explore';
}

/**
 * Remember the lab's tab on this machine.
 * @param {LabTab} tab - The tab.
 */
export function setLabTab(tab) {
  void setMachinePref(TAB_PREF, tab === 'build' ? 'build' : 'explore');
}

/**
 * This window's lab, made the first time it is asked for. It follows extension
 * reloads, so an edited soundscape is heard at once.
 * @returns {Lab} The lab.
 */
export function soundscapeLab() {
  if (!windowLab) {
    const lab = createLab();
    windowLab = lab;
    document.addEventListener(REGISTRIES_RELOADED, () => lab.refresh(availableSoundscapes()));
  }
  return windowLab;
}

/**
 * Say that a pin shows the lab, which stops a settings Preview still playing.
 * When the last one goes the lab stops, and so does its mute on the live soundscape. The board remounts a pin in the same task
 * it tore it down (an extension reload), so the lab is stopped only if no pin
 * has come back by the next microtask.
 * @returns {() => void} Says the pin has gone.
 */
export function attachLab() {
  attached++;
  if (onceTimer) clearTimeout(onceTimer);
  onceTimer = null;
  // The lab in view is what is auditioned: a settings Preview still going stops.
  endAudition('preview');
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    attached--;
    queueMicrotask(() => {
      if (attached === 0) windowLab?.stop();
    });
  };
}

/**
 * Play one purpose's sound alone on a soundscape, from outside the lab (the
 * Sounds to know in Settings). Unless a pin shows the lab by then, the lab
 * stops a few seconds later, so the live soundscape is muted no longer than the
 * sound lasts.
 * @param {import('./soundscapes.js').SoundscapeChoice} choice - The soundscape.
 * @param {import('juggler/soundscape').SoundPurpose} purpose - What to play.
 */
export function hearOnce(choice, purpose) {
  const lab = soundscapeLab();
  lab.setSoundscape(choice);
  const desk = lab.desks()[0]?.id ?? lab.addDesk();
  lab.audition(purpose, { desk, inContext: false });
  if (attached > 0) return;
  if (onceTimer) clearTimeout(onceTimer);
  onceTimer = setTimeout(() => {
    onceTimer = null;
    if (attached === 0) lab.stop();
  }, ONCE_MS);
}
