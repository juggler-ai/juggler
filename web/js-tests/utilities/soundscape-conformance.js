//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The shared soundscape conformance suite: the kit's `checkSoundscape`
 * (`juggler/soundscape-kit`, the same rules the Soundscape Lab's Check runs
 * and a third-party author can run) against one soundscape, with the host's
 * own seeded streams. Each soundscape runs it from a suite of its own
 * (`_tests/<id>-conformance-test.js` beside it, registered by its extension's
 * `provides.tests`), so the browser pool runs one suite per soundscape side by
 * side. `unit:soundscape-conformance` fails for any shipped soundscape that
 * has no such suite.
 * @module utilities/soundscape-conformance
 */

import { makeRng } from '../../js/services/sonic/rng.js';
import { BUSES, checkSoundscape, PEAK_LIMITS } from '../../sdk/soundscape-kit.js';

/**
 * Run the conformance checks against one soundscape. A soundscape's own
 * conformance entry (`_tests/<id>-conformance-test.js` beside it) is
 * `export const SOUNDSCAPE = X; export const runTests = () => conformanceTests(X);`,
 * so each soundscape is one suite, and the pool runs them side by side.
 * @param {typeof import('juggler/soundscape').default} Klass - The soundscape.
 * @returns {Promise<{passed: number, failed: number, errors: string[], notes: string[]}>} Counts of rules kept and
 *   broken, each failure, and each bus's measured peak (logged whether it passed or not).
 */
export async function conformanceTests(Klass) {
  const name = Klass.MANIFEST.id;
  const { passed, failed, failures, peaks } = await checkSoundscape(Klass, { rng: (s) => makeRng(s) });
  const measured = BUSES.map((b) => `${b} ${peaks[b].toFixed(1)}`).join(', ');
  return {
    passed,
    failed,
    errors: failures.map((f) => `${name}: ${f}`),
    notes: [`${name} bus peaks: ${measured} dBFS (limits ${BUSES.map((b) => `${b} ${PEAK_LIMITS[b]}`).join(', ')})`],
  };
}
