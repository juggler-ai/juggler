//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Ambient-sound settings tests. Two things here go wrong silently: a stored
 * soundscape that is no longer installed must still play Orrery rather than
 * nothing, and the Preview's script must still reach every moment it exists to
 * demonstrate once the activity model's thresholds move (a script that no
 * longer frustrates plays fine and shows nothing).
 *
 * The rest is the Preview's lifecycle, which goes wrong as a button stuck on
 * Stop, a made-up turn heard over real ones, sound arriving after Stop, or the
 * live soundscape muted for good: audio that never starts, recordings that
 * load slowly or fail, a room that throws, the user's sound choice, and the
 * Soundscape Lab taking over (or being taken over). The audio context is
 * offline; the mute is a real one with no other windows.
 * @module unit-tests/sonic-preview-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape, { loadSamples } from '../../sdk/soundscape.js';
import { createActivityModel } from '../../js/services/sonic/activity-model.js';
import {
  previewEvents, PREVIEW_DESK, startPreview, stopPreview, isPreviewing, __setPreviewDepsForTests,
} from '../../js/services/sonic/preview.js';
import { resolveSoundscape, soundscapeKey, DEFAULT_SOUNDSCAPE } from '../../js/services/sonic/soundscapes.js';
import { createRoom } from '../../js/services/sonic/room.js';
import { createLiveMute } from '../../js/services/sonic/live-mute.js';
import { createLab } from '../../js/services/sonic/lab.js';
import { SOUND_PURPOSES } from '../../sdk/soundscape.js';

/** A soundscape that plays nothing. */
class SilentSoundscape extends Soundscape {
  static MANIFEST = { id: 'silent', name: 'Silent', version: '1.0.0', description: 'Plays nothing' };

  /** @returns {import('juggler/soundscape').SoundEnsemble} An ensemble of nothing. */
  createEnsemble() {
    const nothing = () => {};
    return {
      createPerformer: () => ({ setState: nothing, gesture: nothing, signal: nothing, setLevels: nothing, restore: nothing, dispose: nothing }),
      advance: nothing,
      roomChanged: nothing,
      dispose: nothing,
    };
  }
}

/** The same, shipping a recording, so it loads before it plays. */
class RecordedSoundscape extends SilentSoundscape {
  static MANIFEST = { id: 'recorded', name: 'Recorded', version: '1.0.0', description: 'Loads first' };

  static SAMPLES = { take: 'https://example.invalid/take.webm' };
}

/**
 * The Preview with everything outside it a fake, but for a real room.
 * @param {Partial<import('../../js/services/sonic/preview.js').PreviewDeps>} [overrides]
 * @returns {{ mute: import('../../js/services/sonic/live-mute.js').LiveMute, rooms: unknown[], ac: OfflineAudioContext, restore: () => void }} The rig.
 */
function previewRig(overrides = {}) {
  const ac = new window.OfflineAudioContext(2, 22050, 22050);
  const mute = createLiveMute({ locks: null, channel: null, report: () => {} });
  /** @type {unknown[]} */
  const rooms = [];
  const restore = __setPreviewDepsForTests({
    runOnContext: (fn) => fn(/** @type {AudioContext} */ (/** @type {unknown} */ (ac))),
    onContextRebuilt: () => () => {},
    audioSink: (c) => c.destination,
    createRoom: (opts) => {
      const room = createRoom({ ...opts, acquire: () => () => {} });
      rooms.push(room);
      return room;
    },
    loadSamples,
    mute: () => mute,
    every: () => () => {},
    later: () => {},
    report: () => {},
    ...overrides,
  });
  return { mute, rooms, ac, restore };
}

/** Let resolved loads and their continuations run. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of assertions that passed.
 * @property {number} failed Number of assertions that failed.
 * @property {string[]} errors Collected failure messages.
 */

/**
 * @param {string} key
 * @returns {import('../../js/services/sonic/soundscapes.js').SoundscapeChoice} A choice standing for an installed soundscape.
 */
const choice = (key) => ({ key, name: key, SoundscapeClass: Soundscape });

/**
 * @returns {Promise<TestResult>} Resolves to counts of passed/failed assertions and any error messages.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => (void | Promise<void>)} fn
   */
  async function run(label, fn) {
    try {
      await fn();
      passed++;
    } catch (err) {
      failed++;
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await run('a stored soundscape is played while it is installed', () => {
    const soundscapes = [choice(DEFAULT_SOUNDSCAPE), choice('@acme/sounds/rain')];
    assert(resolveSoundscape('@acme/sounds/rain', soundscapes)?.key === '@acme/sounds/rain', 'the stored soundscape was not chosen');
  });

  await run('a missing or malformed stored soundscape falls back to Orrery', () => {
    const soundscapes = [choice('@acme/sounds/rain'), choice(DEFAULT_SOUNDSCAPE)];
    for (const stored of ['@gone/ext/set', undefined, null, 42, '']) {
      const got = resolveSoundscape(stored, soundscapes)?.key;
      assert(got === DEFAULT_SOUNDSCAPE, `stored ${JSON.stringify(stored)} resolved to ${got}`);
    }
  });

  await run('without Orrery, the first soundscape plays; with none, nothing', () => {
    assert(resolveSoundscape('@gone/ext/set', [choice('@acme/sounds/rain')])?.key === '@acme/sounds/rain', 'no fallback to the first soundscape');
    assert(resolveSoundscape(DEFAULT_SOUNDSCAPE, []) === null, 'a soundscape resolved from an empty list');
  });

  await run('a soundscape is keyed by its extension', () => {
    assert(soundscapeKey('@juggler/core', 'orrery') === DEFAULT_SOUNDSCAPE, 'Orrery\'s key is not the default');
    assert(soundscapeKey(null, 'loose') === 'loose', 'a soundscape with no extension is not keyed by its id');
  });

  await run('the preview script reaches every moment it demonstrates', () => {
    const events = previewEvents();
    assert(events.length > 0, 'the script is empty');
    assert(events.every((ev, i) => ev.desk === PREVIEW_DESK && (i === 0 || ev.t >= (events[i - 1]?.t ?? 0))),
      'events are not sorted on the preview desk');
    const last = events.at(-1)?.t ?? 0;
    assert(last >= 20 && last <= 32, `the script lasts ${last} s`);
    const model = createActivityModel();
    /** @type {import('../../js/services/sonic/activity-model.js').ActivityOutput[]} */
    const outs = [];
    for (const ev of events) outs.push(...model.advance(ev.t), ...model.apply(ev));
    outs.push(...model.advance(last + 4));
    const seen = new Set(outs.map((o) => (o.type === 'state' ? `state:${o.state}` : o.type === 'levels' ? 'levels' : `${o.type}:${o.kind}`)));
    for (const want of ['state:thinking', 'state:writing', 'state:read', 'state:search', 'state:edit', 'state:run', 'state:waiting',
      'gesture:start:read', 'gesture:start:search', 'gesture:start:edit', 'gesture:start:run', 'gesture:end:run',
      'signal:waiting', 'signal:answered', 'signal:frustrated', 'signal:done']) {
      assert(seen.has(want), `the preview never reaches ${want}`);
    }
    assert(!seen.has('signal:stalled'), 'the preview stalls');
    const failedRuns = outs.filter((o) => o.type === 'gesture' && o.kind === 'end:run' && o.detail?.ok === false).length;
    const passedRuns = outs.filter((o) => o.type === 'gesture' && o.kind === 'end:run' && o.detail?.ok === true).length;
    assert(failedRuns >= 2 && passedRuns >= 1, `runs: ${failedRuns} failed, ${passedRuns} passed`);
    assert(outs.filter((o) => o.type === 'signal' && o.kind === 'done').length === 1, 'done is not signalled exactly once');
  });

  /**
   * Run a lifecycle case with its rig, always putting the browser's own back.
   * @param {string} label
   * @param {Partial<import('../../js/services/sonic/preview.js').PreviewDeps>} overrides
   * @param {(rig: ReturnType<typeof previewRig>) => Promise<void>} fn
   * @returns {Promise<void>} Once the case has run.
   */
  const lifecycle = (label, overrides, fn) => run(label, async () => {
    const rig = previewRig(overrides);
    try {
      await fn(rig);
    } finally {
      stopPreview();
      rig.restore();
    }
  });

  await lifecycle('audio that cannot be started ends the Preview and gives live sound back', {
    runOnContext: (_fn, _label, options) => options?.onGiveUp(),
  }, async ({ mute }) => {
    let ended = 0;
    startPreview({ SoundscapeClass: SilentSoundscape, soundscapeId: 'test/silent', volume: 0.5, onEnd: () => { ended++; } });
    assert(!isPreviewing(), 'the Preview still shows as playing with no audio');
    assert(ended === 1, `onEnd was called ${ended} times`);
    assert(!mute.muted, 'the live soundscape stayed muted');
  });

  /** @type {((bank: import('juggler/soundscape').SampleBank) => void)[]} */
  const loads = [];
  await lifecycle('Stop while the recordings load: nothing is heard when they arrive', {
    loadSamples: () => new Promise((resolve) => { loads.push(resolve); }),
  }, async ({ mute, rooms }) => {
    startPreview({ SoundscapeClass: RecordedSoundscape, soundscapeId: 'test/recorded', volume: 0.5 });
    assert(isPreviewing() && mute.muted, 'the Preview did not start while it loaded');
    stopPreview();
    assert(!mute.muted, 'Stop left the live soundscape muted');
    for (const resolve of loads.splice(0)) resolve({ get: () => null, has: () => false });
    await settle();
    assert(rooms.length === 0, 'a room was built after Stop');
  });

  await lifecycle('recordings that fail to load end the Preview', {
    loadSamples: () => Promise.reject(new Error('the disk is gone')),
  }, async ({ mute }) => {
    let ended = 0;
    startPreview({ SoundscapeClass: RecordedSoundscape, soundscapeId: 'test/recorded', volume: 0.5, onEnd: () => { ended++; } });
    await settle();
    assert(!isPreviewing() && ended === 1, `after a failed load: previewing=${isPreviewing()}, ended ${ended} times`);
    assert(!mute.muted, 'the live soundscape stayed muted');
  });

  await lifecycle('a room that throws as it is built ends the Preview', {
    createRoom: () => { throw new Error('no analyser'); },
  }, async ({ mute }) => {
    startPreview({ SoundscapeClass: SilentSoundscape, soundscapeId: 'test/silent', volume: 0.5 });
    assert(!isPreviewing() && !mute.muted, `previewing=${isPreviewing()}, muted=${mute.muted}`);
  });

  await lifecycle('the Preview mutes live sound while it plays, and a sound choice stops it', {}, async ({ mute, rooms }) => {
    startPreview({ SoundscapeClass: SilentSoundscape, soundscapeId: 'test/silent', volume: 0.5 });
    assert(isPreviewing() && rooms.length === 1, 'the Preview did not start');
    assert(mute.muted, 'a made-up turn played over the live soundscape');
    mute.requestRelease();
    assert(!isPreviewing(), 'choosing a sound left the Preview playing');
    assert(!mute.muted, 'the live soundscape stayed muted');
  });

  await lifecycle('the Lab starting stops the Preview, and the Preview starting stops the Lab', {}, async ({ mute, ac }) => {
    const lab = createLab({
      runOnContext: (fn) => fn(/** @type {AudioContext} */ (/** @type {unknown} */ (ac))),
      onContextRebuilt: () => () => {},
      audioSink: (c) => c.destination,
      createRoom: (opts) => createRoom({ ...opts, acquire: () => () => {} }),
      loadSamples,
      every: () => () => {},
      later: () => () => {},
      report: () => {},
      mute,
      wallNow: () => 0,
      random: () => 0.5,
    });
    try {
      lab.setSoundscape({ key: 'test/silent', name: 'Silent', SoundscapeClass: SilentSoundscape });
      startPreview({ SoundscapeClass: SilentSoundscape, soundscapeId: 'test/silent', volume: 0.5 });
      const purpose = SOUND_PURPOSES.find((p) => p.id === 'call-question');
      if (!purpose) throw new Error('no call-question purpose');
      lab.audition(purpose, { desk: 'lab-1', inContext: false });
      assert(!isPreviewing(), 'the Preview played on under the Lab');
      assert(lab.status().playing && mute.muted, `the Lab: playing=${lab.status().playing}, muted=${mute.muted}`);
      startPreview({ SoundscapeClass: SilentSoundscape, soundscapeId: 'test/silent', volume: 0.5 });
      assert(!lab.status().playing, 'the Lab played on under the Preview');
      assert(isPreviewing() && mute.muted, `the Preview: playing=${isPreviewing()}, muted=${mute.muted}`);
      stopPreview();
      assert(!mute.muted, 'the live soundscape stayed muted once both had stopped');
    } finally {
      lab.dispose();
    }
  });

  return { passed, failed, errors };
}
