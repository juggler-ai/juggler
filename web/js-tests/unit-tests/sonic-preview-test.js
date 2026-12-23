//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Ambient-sound settings tests. Two things here go wrong silently: a stored
 * soundscape that is no longer installed must still play Orrery rather than
 * nothing, and the Preview's script must still reach every moment it exists to
 * demonstrate once the activity model's thresholds move (a script that no
 * longer frustrates plays fine and shows nothing).
 * @module unit-tests/sonic-preview-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape from '../../sdk/soundscape.js';
import { createActivityModel } from '../../js/services/sonic/activity-model.js';
import { previewEvents, PREVIEW_DESK } from '../../js/services/sonic/preview.js';
import { resolveSoundscape, soundscapeKey, DEFAULT_SOUNDSCAPE } from '../../js/services/sonic/soundscapes.js';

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

  return { passed, failed, errors };
}
