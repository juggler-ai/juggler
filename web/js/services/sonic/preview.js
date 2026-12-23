//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The settings Preview for ambient activity sounds: a scripted turn of about
 * 27 seconds (the Soundscape Lab's first situation, from `scenarios.js`),
 * played live through the activity model and a room on the shared audio
 * context — thinking, a read, a search, an edit, a failing test run
 * twice (frustration), a question answered, a fix that passes, then done.
 *
 * It drives the room the way a live feed will: a pump every
 * {@link PUMP_MS} moves the script, the model and the soundscape up to a short
 * lookahead past the audio clock. If the shared context is discarded mid-play
 * the room is rebuilt on the new one from the model's snapshot, silently, and
 * the script carries on.
 * @module services/sonic/preview
 */

import { createActivityModel } from './activity-model.js';
import { createRoom } from './room.js';
import { singleTurnScenario } from './scenarios.js';
import { audioSink, onContextRebuilt, runOnContext } from '../../utils/audio-engine.js';
import { reportFault } from '../../utils/fault-report.js';
import { loadSamples, needsLoading, NO_SAMPLES } from '../../../sdk/soundscape.js';

/** The preview's one desk. */
export const PREVIEW_DESK = 'preview';
const PUMP_MS = 100;
/** How far past the audio clock the script and the soundscape are scheduled. */
const LOOKAHEAD = 0.3;
/** Seconds the room keeps ringing after the script's last event. */
const TAIL = 4;
const FADE = 0.6;

/**
 * The scripted turn, in script seconds from 0, sorted by time: the lab's
 * first situation (`scenarios.js`), on the preview's desk.
 * @returns {import('./activity-model.js').ActivityEvent[]} The events.
 */
export function previewEvents() {
  return singleTurnScenario(PREVIEW_DESK).events;
}

/**
 * @typedef {object} PreviewOptions
 * @property {typeof import('juggler/soundscape').default} SoundscapeClass - The soundscape to play.
 * @property {string} soundscapeId - `<extension id>/<soundscape id>`.
 * @property {number} volume - 0..1.
 * @property {() => void} [onEnd] - Called once when it stops, by itself or by {@link stopPreview}.
 */

/**
 * @typedef {object} Playing
 * @property {(v: number) => void} setVolume - Change the volume while it plays.
 * @property {() => void} stop - Fade out and stop.
 */

/** @type {Playing|null} */
let current = null;

/**
 * Play the preview, stopping one already playing. Call the audio engine's
 * `unlockAudio` from the click first, so autoplay policy lets it sound.
 * @param {PreviewOptions} options
 * @returns {void}
 */
export function startPreview({ SoundscapeClass, soundscapeId, volume, onEnd }) {
  stopPreview();
  const events = previewEvents();
  const lastAt = events.at(-1)?.t ?? 0;
  const model = createActivityModel();
  let next = 0;
  /** Script time the pump has reached. */
  let reached = 0;
  let vol = volume;
  let stopped = false;
  /** @type {ReturnType<typeof setInterval>|null} */
  let timer = null;
  /** @type {{ ac: AudioContext, room: ReturnType<typeof createRoom>, t0: number }|null} */
  let live = null;

  /** Counts builds begun, so a recordings load a newer build overtook is dropped. */
  let building = 0;

  /**
   * Build a room on `ac` once the soundscape's context is prepared and its
   * recordings have loaded (at once when it has neither), taking up the
   * model's current state silently.
   * @param {AudioContext} ac
   * @returns {void}
   */
  const build = (ac) => {
    if (stopped) return;
    const gen = ++building;
    if (!needsLoading(SoundscapeClass)) {
      start(ac, NO_SAMPLES);
      return;
    }
    void loadSamples(SoundscapeClass, ac, { log: ({ error }) => reportFault(`soundscape:${soundscapeId}`, error) }).then((samples) => {
      if (gen === building && !stopped && !live && ac.state !== 'closed') start(ac, samples);
    });
  };

  /**
   * Build the room itself, its recordings loaded.
   * @param {AudioContext} ac
   * @param {import('juggler/soundscape').SampleBank} samples
   * @returns {void}
   */
  const start = (ac, samples) => {
    const room = createRoom({ ctx: ac, soundscape: new SoundscapeClass(), soundscapeId, output: audioSink(ac), seed: 'preview', volume: vol, samples });
    const t0 = ac.currentTime + 0.15 - reached;
    room.addDesk(PREVIEW_DESK);
    if (reached > 0) room.restore(model.snapshot(), t0 + reached);
    live = { ac, room, t0 };
    if (!timer) timer = setInterval(pump, PUMP_MS);
    pump();
  };

  /**
   * Move the script, the model and the soundscape up to the lookahead.
   * @returns {void}
   */
  const pump = () => {
    if (!live || stopped) return;
    const { ac, room, t0 } = live;
    const horizon = ac.currentTime + LOOKAHEAD - t0;
    /**
     * @param {import('./activity-model.js').ActivityOutput[]} outs
     * @returns {void}
     */
    const play = (outs) => {
      for (const out of outs) {
        room.advance(t0 + out.t);
        room.apply(out, t0 + out.t);
      }
    };
    for (let ev = events[next]; ev && ev.t <= horizon; ev = events[++next]) {
      play(model.advance(ev.t));
      play(model.apply(ev));
      // Nobody is looking at the preview's desk, so its question is called, as
      // an alert would call it.
      if (ev.e === 'waiting') play([{ type: 'signal', desk: PREVIEW_DESK, t: ev.t, kind: 'call', detail: ev.kind }]);
    }
    play(model.advance(Math.max(reached, horizon)));
    reached = Math.max(reached, horizon);
    room.advance(t0 + reached);
    if (reached >= lastAt + TAIL) stop();
  };

  const offRebuilt = onContextRebuilt(() => {
    // The old context is gone with everything on it; rebuild on the next one.
    live?.room.dispose();
    live = null;
    runOnContext(build, 'soundtrack preview');
  });

  /**
   * Fade out, then let everything go. Idempotent.
   * @returns {void}
   */
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    offRebuilt();
    if (live) {
      const { ac, room } = live;
      room.fadeOut(ac.currentTime, FADE);
      setTimeout(() => room.dispose(), (FADE + 0.2) * 1000);
    }
    live = null;
    if (current === playing) current = null;
    onEnd?.();
  };

  /** @type {Playing} */
  const playing = {
    setVolume(v) {
      vol = v;
      if (live) live.room.setVolume(v, live.ac.currentTime);
    },
    stop,
  };
  current = playing;
  runOnContext(build, 'soundtrack preview');
}

/**
 * Change the playing preview's volume; nothing when none plays.
 * @param {number} volume - 0..1.
 * @returns {void}
 */
export function setPreviewVolume(volume) {
  current?.setVolume(volume);
}

/**
 * Fade out the playing preview; nothing when none plays.
 * @returns {void}
 */
export function stopPreview() {
  current?.stop();
}

/** @returns {boolean} Whether a preview is playing. */
export function isPreviewing() {
  return current !== null;
}
