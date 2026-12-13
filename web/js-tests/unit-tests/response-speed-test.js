//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Reading a response's speed from its transaction blob.
 *
 * The Usage card and View Transaction both show what `responseSpeed` decides,
 * and a wrong figure there is silent: nothing breaks, the user just believes
 * their model is a hundred times faster than it is. So the cases pinned are the
 * ones that produced such a figure — a reply the provider delivered in one
 * burst at the end, and reasoning generated before the first visible token —
 * along with a reply too short to time and the engine's own number winning
 * over the measured one.
 * @module unit-tests/response-speed-test
 */

import { assert } from '../utilities/test-helpers.js';
import { responseSpeed } from '../../js/utils/response-speed.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/** A blob for a 400-token reply whose call took 10 s, the first token arriving after 1.2 s. */
const MEASURED = {
  inputTokens: 5000,
  outputTokens: 400,
  duration: 25000,
  attemptMs: 10000,
  firstOutputMs: 1200,
};

/**
 * @param {object} _ctx - Test context (unused).
 * @returns {Promise<TestResult>} Aggregated results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label - Test label.
   * @param {() => void} fn - Test body.
   */
  const run = (label, fn) => {
    try {
      fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  run('a reply is timed over the whole call that produced it', () => {
    const speed = responseSpeed(MEASURED);
    assert(speed !== null, 'a reply with tokens and a timed call must have a speed');
    assert(speed?.decodeTps === 40, `decode = ${speed?.decodeTps}, want 400 tokens / 10 s = 40 (not the 25 s duration, which holds retries)`);
    assert(speed?.firstTokenMs === 1200, `first token = ${speed?.firstTokenMs}, want 1200`);
    assert(speed?.prefillTps === null, `prefill = ${speed?.prefillTps}, want null: time to first token is not prompt speed`);
    assert(speed?.source === 'measured', `source = ${speed?.source}, want measured`);
  });

  run('a reply delivered in one burst at the end reads at the speed of its call', () => {
    // A claudecode round-trip as recorded: 3.6 s of silence (hidden reasoning),
    // then the whole reply in 15 ms. Timing from its first token gave 18,600.
    const speed = responseSpeed({ inputTokens: 226777, outputTokens: 279, attemptMs: 3581, firstOutputMs: 3566 });
    assert(speed !== null && Math.abs(speed.decodeTps - 279 / 3.581) < 1e-9,
      `decode = ${speed?.decodeTps}, want 279 tokens / 3.581 s ≈ 77.9`);
  });

  run("the engine's own speeds win over the measured one", () => {
    const speed = responseSpeed({ ...MEASURED, decodeTps: 38.5, prefillTps: 950 });
    assert(speed?.decodeTps === 38.5, `decode = ${speed?.decodeTps}, want the engine's 38.5`);
    assert(speed?.prefillTps === 950, `prefill = ${speed?.prefillTps}, want the engine's 950`);
    assert(speed?.firstTokenMs === 1200, 'the measured first token still stands beside them');
    assert(speed?.source === 'engine', `source = ${speed?.source}, want engine`);
  });

  run('an engine speed stands with no timing at all', () => {
    const speed = responseSpeed({ inputTokens: 5000, outputTokens: 400, decodeTps: 12 });
    assert(speed?.decodeTps === 12 && speed?.firstTokenMs === null, `got ${JSON.stringify(speed)}`);
  });

  run('a reply too short to time has no speed', () => {
    const speed = responseSpeed({ ...MEASURED, outputTokens: 6 });
    assert(speed === null, `got ${JSON.stringify(speed)}`);
  });

  run('a blob with nothing to go on has no speed', () => {
    assert(responseSpeed({ inputTokens: 5000, outputTokens: 400, duration: 9000 }) === null,
      'duration includes retries and backoff and must not be read as the call');
    assert(responseSpeed(null) === null, 'no blob, no speed');
    assert(responseSpeed({ ...MEASURED, attemptMs: 0 }) === null, 'an untimed call, no speed');
  });

  return { passed, failed, errors };
}
