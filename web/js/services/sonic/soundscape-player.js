//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Ambient activity sounds, live: the project's activity feed through the
 * activity model into a room on the shared audio context, while the prefs say
 * on.
 *
 * **One window plays a project:** its sound owner (`sound-owner.js`), the one
 * that also chimes. Ownership follows the window in front, and a window that
 * loses it fades out; with no way to agree on an owner, no window plays,
 * rather than every window playing at once.
 *
 * **Alerts.** In Soundscape mode an alert (utils/attention-manager.js) calls in
 * the room, on its conversation's desk, through {@link callInSoundscape}; the
 * chime stands in whenever the room cannot be heard.
 *
 * **Nothing is replayed.** A picture of the room (a late join, a reconnect, a
 * gap) and a seed go into the model with its outputs discarded, then the room
 * takes up the model's states silently (`room.restore`). Only live batches are
 * heard.
 *
 * **Driving.** Like the settings Preview (`preview.js`): a pump every
 * {@link PUMP_MS} moves the model and the soundscape to a lookahead past now, longer
 * while the page is hidden, whose timers the browser throttles. Feed time maps
 * onto the audio clock by an offset fixed when the room is built. While the
 * connection is down the room falls silent and the model is not moved on, so a
 * desk nobody can hear from is not called stalled.
 *
 * **The lab.** While the Soundscape Lab plays, in this window or another, the
 * room is silent as it is with the connection down (`live-mute.js`), and its
 * calls are refused so the chime stands in.
 *
 * A room that autoplay policy will not yet let sound (no gesture since the
 * page loaded) is built the moment the shared context first runs
 * (`whenAudioRuns`). A rebuilt shared context gets a new room from the model's snapshot; a new soundscape
 * in the prefs fades the old room out and builds the new one the same way; a
 * new volume is applied in place. A soundscape that keeps throwing is switched off by
 * the room, and this service carries on around it.
 * @module services/sonic/soundscape-player
 */

import { createActivityModel } from './activity-model.js';
import { listenToActivity } from './activity-feed.js';
import { soundOwner } from './sound-owner.js';
import { liveMute } from './live-mute.js';
import { createRoom } from './room.js';
import { availableSoundscapes, resolveSoundscape, sameSoundscape } from './soundscapes.js';
import { ATTENTION_PREFS_EVENT, followAttentionPrefs, getAttentionPrefs } from '../../utils/attention-prefs.js';
import { audioSink, onContextRebuilt, whenAudioRuns } from '../../utils/audio-engine.js';
import { reportFault } from '../../utils/fault-report.js';
import { loadSamples, needsLoading, NO_SAMPLES } from '../../../sdk/soundscape.js';

const PUMP_MS = 100;
/** How far past now the model and the soundscape are scheduled, in seconds. */
const LOOKAHEAD = 0.3;
/** The same while the page is hidden and its timers run about once a second. */
const HIDDEN_LOOKAHEAD = 1.2;
/** Seconds between hearing an event and the audio clock playing it. */
const LATENCY = 0.15;
const FADE = 0.8;
const CONTEXT_NAME = 'soundscape';

/**
 * @typedef {object} SoundscapePlayerDeps
 * @property {() => { enabled: boolean, soundscape: string, volume: number }} getPrefs - The current prefs.
 * @property {(fn: () => void) => () => void} onPrefs - Hears the prefs change.
 * @property {(stored: string) => import('./soundscapes.js').SoundscapeChoice|null} resolveSoundscape - The soundscape to play for the stored key.
 * @property {(listener: import('./activity-feed.js').ActivityListener) => { stop: () => void }} createFeed - Starts listening to the project's activity.
 * @property {Pick<import('./sound-owner.js').SoundOwner, 'isOwner'|'onChange'>} owner - Whether this window is the one heard.
 * @property {Pick<import('./live-mute.js').LiveMute, 'muted'|'onChange'>} mute - Whether the Soundscape Lab has muted the live soundscape.
 * @property {(fn: (ac: AudioContext) => void, name: string) => void} whenAudioRuns - Runs `fn` on the shared context once it runs, however late that is.
 * @property {(fn: () => void) => () => void} onContextRebuilt - Hears the shared context being replaced.
 * @property {(ac: AudioContext) => AudioNode} audioSink - Where the room's mix goes.
 * @property {(options: import('./room.js').RoomOptions) => import('./room.js').Room} createRoom - Builds a room.
 * @property {typeof loadSamples} loadSamples - Loads a soundscape's recordings.
 * @property {() => string[]} order - Conversation ids as the sidebar draws them.
 * @property {(fn: () => void) => () => void} onReorder - Hears that order change.
 * @property {() => boolean} hidden - Whether the page is hidden (its timers are throttled).
 * @property {() => number} now - Local monotonic seconds, the feed's clock.
 * @property {(fn: () => void, ms: number) => () => void} every - Repeats `fn`; returns its stop.
 * @property {(fn: () => void, ms: number) => void} later - Runs `fn` once, later.
 * @property {(source: string, error: unknown) => void} report - Reports a fault.
 */

/**
 * @typedef {object} SoundscapePlayer
 * @property {() => void} stop - Fade out and stop listening.
 * @property {() => void} refresh - Read the prefs and the installed soundscapes again.
 * @property {(convId: string, detail: string, desk?: string) => boolean} call - Call the user to a conversation in the
 *   room, on `desk` (the sub-thread a wait came from) while it is open, else on the conversation's own; false when the
 *   room cannot be heard.
 */

/**
 * @param {string} type - A window event.
 * @returns {(fn: () => void) => () => void} A subscription to it.
 */
const onWindow = (type) => (fn) => {
  window.addEventListener(type, fn);
  return () => window.removeEventListener(type, fn);
};

/** @returns {{ enabled: boolean, soundscape: string, volume: number }} The soundscape prefs, as the service reads them. */
function soundscapePrefs() {
  const { soundMode, soundscape } = getAttentionPrefs();
  return { enabled: soundMode === 'soundscape', soundscape: soundscape.key, volume: soundscape.volume };
}

/** @returns {Omit<SoundscapePlayerDeps, 'owner'|'mute'>} The browser's own, but for the owner and the mute, which are made only when wanted. */
function browserDeps() {
  return {
    getPrefs: soundscapePrefs,
    onPrefs: onWindow(ATTENTION_PREFS_EVENT),
    resolveSoundscape: (stored) => resolveSoundscape(stored, availableSoundscapes()),
    // The window's one feed, which its alerts listen to as well.
    createFeed: (options) => ({ stop: listenToActivity(options) }),
    whenAudioRuns,
    onContextRebuilt,
    audioSink: (ac) => audioSink(ac),
    createRoom,
    loadSamples,
    order: () => [],
    onReorder: () => () => {},
    hidden: () => document.hidden,
    now: () => performance.now() / 1000,
    every: (fn, ms) => {
      const id = setInterval(fn, ms);
      return () => clearInterval(id);
    },
    later: (fn, ms) => { setTimeout(fn, ms); },
    report: (source, error) => reportFault(source, error),
  };
}

/**
 * @typedef {object} Live
 * @property {AudioContext} ac - The context the room plays on.
 * @property {import('./room.js').Room} room - The room.
 * @property {number} t0 - Audio time of feed time 0.
 * @property {string} key - The soundscape it plays.
 * @property {typeof import('juggler/soundscape').default} SoundscapeClass - The class it plays, which an extension reload replaces under the same key.
 */

/**
 * Play the project's activity while the prefs say on and this window owns the
 * project's sound.
 * @param {Partial<SoundscapePlayerDeps>} [deps] - Overrides of the browser's own, for tests.
 * @returns {SoundscapePlayer} The service.
 */
export function createSoundscapePlayer(deps = {}) {
  /** @type {SoundscapePlayerDeps} */
  const d = { ...browserDeps(), owner: deps.owner ?? soundOwner(), mute: deps.mute ?? liveMute(), ...deps };
  let prefs = d.getPrefs();
  let stopped = false;

  /** @type {{ stop: () => void }|null} */
  let feed = null;
  let model = createActivityModel();
  /** @type {Map<string, { parentId?: string, depth: number }>} Open desks, in the order they opened. */
  const desks = new Map();
  /** @type {Live|null} */
  let live = null;
  /** @type {(() => void)|null} */
  let stopPump = null;
  /** @type {(() => void)|null} */
  let offRebuilt = null;
  /** Whether the connection is down. */
  let lost = false;
  /** Whether starting to play threw. */
  let broken = false;
  /** Counts builds begun, so a recordings load that a newer build or an end overtook is dropped. */
  let building = 0;

  /** @returns {boolean} Whether this window is playing: listening, with a room or about to build one. */
  const playing = () => feed !== null;
  const wanting = () => !stopped && !broken && prefs.enabled && d.owner.isOwner;
  /** @returns {number} The room's volume: silent while the connection is down or the lab has muted it. */
  const heard = () => (lost || d.mute.muted ? 0 : prefs.volume);

  // ── The room ──────────────────────────────────────────────────────────

  /**
   * @param {number} t - Feed time.
   * @returns {number} Audio time, never before the context's clock.
   */
  const audioAt = (t) => (live ? Math.max(live.ac.currentTime, live.t0 + t) : 0);

  /**
   * Play model outputs.
   * @param {import('./activity-model.js').ActivityOutput[]} outs - The outputs.
   */
  const play = (outs) => {
    if (!live) return;
    for (const out of outs) {
      const when = audioAt(out.t);
      live.room.advance(when);
      live.room.apply(out, when);
    }
  };

  /**
   * Build a room on `ac` with the current soundscape, taking up the model
   * silently. A soundscape that ships recordings or prepares its context is
   * built once that is done, if it is still wanted then; one that has neither
   * is built at once.
   * @param {AudioContext} ac - The context.
   */
  const build = (ac) => {
    if (!playing() || live) return;
    const choice = d.resolveSoundscape(prefs.soundscape);
    if (!choice) return;
    const gen = ++building;
    if (!needsLoading(choice.SoundscapeClass)) {
      start(ac, choice, NO_SAMPLES);
      return;
    }
    void d.loadSamples(choice.SoundscapeClass, ac, {
      log: ({ error }) => d.report(`soundscape:${choice.key}`, error),
    }).then((samples) => {
      const still = gen === building && playing() && !live && ac.state !== 'closed'
        && sameSoundscape(d.resolveSoundscape(prefs.soundscape), choice);
      if (still) start(ac, choice, samples);
    });
  };

  /**
   * Build the room itself, its recordings loaded.
   * @param {AudioContext} ac - The context.
   * @param {import('./soundscapes.js').SoundscapeChoice} choice - The soundscape.
   * @param {import('juggler/soundscape').SampleBank} samples - Its recordings.
   */
  const start = (ac, choice, samples) => {
    /** @type {import('juggler/soundscape').default} */
    let soundscape;
    try {
      soundscape = new choice.SoundscapeClass();
    } catch (err) {
      // An extension's soundscape: its fault, and nothing plays until another is chosen.
      d.report(`soundscape:${choice.key}`, err);
      return;
    }
    const room = d.createRoom({
      ctx: ac, soundscape, soundscapeId: choice.key, output: d.audioSink(ac), seed: 'soundscape', volume: heard(), samples,
    });
    const now = d.now();
    live = { ac, room, t0: ac.currentTime + LATENCY - now, key: choice.key, SoundscapeClass: choice.SoundscapeClass };
    for (const [id, info] of desks) room.addDesk(id, info);
    room.arrange(d.order());
    room.restore(model.snapshot(), audioAt(now));
  };

  /**
   * Fade a room out and let it go.
   * @param {Live} l - The room.
   */
  const fade = (l) => {
    l.room.fadeOut(l.ac.currentTime, FADE);
    d.later(() => l.room.dispose(), (FADE + 0.2) * 1000);
  };

  /** Move the model and the soundscape on to the lookahead. */
  const pump = () => {
    if (!live || lost) return;
    const horizon = d.now() + (d.hidden() ? HIDDEN_LOOKAHEAD : LOOKAHEAD);
    play(model.advance(horizon));
    live.room.advance(live.t0 + horizon);
  };

  // ── The feed ──────────────────────────────────────────────────────────

  /**
   * Take up one batch from the feed.
   * @param {import('./activity-feed.js').FeedBatch} batch - The batch.
   */
  const onBatch = (batch) => {
    if (batch.reset) {
      const keep = new Set(batch.events.filter((ev) => ev.e === 'desk.start').map((ev) => ev.desk));
      for (const id of desks.keys()) if (!keep.has(id)) live?.room.removeDesk(id, audioAt(d.now()));
      desks.clear();
      model = createActivityModel();
      const wasLost = lost;
      lost = false;
      if (wasLost && live) live.room.setVolume(heard(), live.ac.currentTime);
    }
    /** @type {Set<string>} */
    const touched = new Set();
    for (const ev of batch.events) {
      if (ev.e === 'desk.start') {
        const parent = ev.parent ? desks.get(ev.parent) : undefined;
        const info = { ...(ev.parent ? { parentId: ev.parent } : {}), depth: parent ? parent.depth + 1 : 0 };
        desks.set(ev.desk, info);
        live?.room.addDesk(ev.desk, info);
        touched.add(ev.desk);
      } else if (ev.e === 'desk.end') {
        desks.delete(ev.desk);
        model.forget(ev.desk);
        touched.delete(ev.desk);
        live?.room.removeDesk(ev.desk, audioAt(ev.t));
      } else {
        touched.add(ev.desk);
        const outs = [...model.advance(ev.t), ...model.apply(ev)];
        if (!batch.silent) play(outs);
      }
    }
    if (batch.silent && live) {
      live.room.restore(model.snapshot().filter((s) => batch.reset || touched.has(s.desk)), audioAt(d.now()));
    }
  };

  /** The connection went: fall silent until the next picture. */
  const onLost = () => {
    lost = true;
    if (live) live.room.setVolume(0, live.ac.currentTime);
  };

  // ── Holding the room ──────────────────────────────────────────────────

  /** This window plays: listen and build the room. */
  const begin = () => {
    lost = false;
    model = createActivityModel();
    desks.clear();
    // The room hears each batch first, so a desk the batch opens is there for
    // the alert it brings to call on.
    feed = d.createFeed({ onBatch, onLost, first: true });
    offRebuilt = d.onContextRebuilt(() => {
      // The old context is gone with everything on it; rebuild on the next one.
      live?.room.dispose();
      live = null;
      d.whenAudioRuns(build, CONTEXT_NAME);
    });
    stopPump = d.every(pump, PUMP_MS);
    d.whenAudioRuns(build, CONTEXT_NAME);
  };

  /** This window stops playing: fade and stop listening. */
  const end = () => {
    building++;
    feed?.stop();
    feed = null;
    stopPump?.();
    stopPump = null;
    offRebuilt?.();
    offRebuilt = null;
    if (live) fade(live);
    live = null;
    desks.clear();
    model = createActivityModel();
  };

  /** Act on the prefs and the ownership as they stand. */
  const sync = () => {
    prefs = d.getPrefs();
    if (!wanting()) {
      if (playing()) end();
      return;
    }
    if (!playing()) {
      try {
        begin();
      } catch (err) {
        // Then this window stops trying, rather than begin and fail forever.
        d.report('soundscape', err);
        broken = true;
        end();
      }
      return;
    }
    if (!live) {
      d.whenAudioRuns(build, CONTEXT_NAME);
      return;
    }
    if (!sameSoundscape(d.resolveSoundscape(prefs.soundscape), live)) {
      const { ac } = live;
      fade(live);
      live = null;
      build(ac);
      return;
    }
    live.room.setVolume(heard(), live.ac.currentTime);
  };

  const offPrefs = d.onPrefs(sync);
  const offOwner = d.owner.onChange(sync);
  const offMute = d.mute.onChange(sync);
  const offReorder = d.onReorder(() => live?.room.arrange(d.order()));
  sync();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      offPrefs();
      offOwner();
      offMute();
      offReorder();
      end();
    },
    refresh: sync,
    call(convId, detail, desk) {
      if (!live || lost || d.mute.muted || live.room.disabled || !desks.has(convId)) return false;
      const at = desk && desks.has(desk) ? desk : convId;
      const when = audioAt(d.now());
      live.room.advance(when);
      live.room.apply({ type: 'signal', desk: at, t: d.now(), kind: 'call', detail }, when);
      return true;
    },
  };
}

/** @type {SoundscapePlayer|null} */
let running = null;

/**
 * Start the window's ambient sounds for a session, stopping those of the
 * session before it. Desks are laid out as the sidebar draws the conversations.
 * @param {any} session - The session.
 * @param {() => string[]} order - Its conversation ids as the sidebar draws them.
 * @returns {void}
 */
export function startSoundscapePlayer(session, order) {
  void followAttentionPrefs();
  running?.stop();
  running = createSoundscapePlayer({
    order,
    onReorder: (fn) => session.subscribe('conversation:reordered', fn),
  });
}

/**
 * Read the prefs and the installed soundscapes again: for when the soundscapes load.
 * @returns {void}
 */
export function refreshSoundscapePlayer() {
  running?.refresh();
}

/**
 * Call the user to a conversation in this window's room: an alert, in the
 * voice of the soundscape playing. The room cannot be heard while it is not this
 * window's, is still being built, was switched off after faults, the
 * connection is down, or the Soundscape Lab has muted it; then the caller
 * chimes instead.
 * @param {string} convId - The conversation.
 * @param {string} detail - `question` | `approval` for a wait, how the turn ended for a rest.
 * @param {string} [desk] - The desk to call on: the sub-thread a wait came from; the conversation's own when omitted or closed.
 * @returns {boolean} Whether the room took the call.
 */
export function callInSoundscape(convId, detail, desk) {
  return running?.call(convId, detail, desk) ?? false;
}
