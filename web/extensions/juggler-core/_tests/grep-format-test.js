//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * grep's content mode with context lines (-A / -B / -C), as the model reads
 * it: each line once where two matches' context overlaps, a line that matches
 * shown as a match even when it is also another's context, and `--` between
 * runs that are not adjacent — grep's own layout.
 * @module unit-tests/grep-format-test
 */

import { assert } from '../../../js-tests/utilities/test-helpers.js';
import { formatGrepResults } from '../context-items/search/grep-format.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * @param {number} n - Line number
 * @returns {{line: string, content: string}} The line as the op returns it
 */
const ln = (n) => ({ line: String(n), content: `l${n}` });

/**
 * A match on line n with the given lines around it.
 * @param {number} n - The matching line
 * @param {number[]} before - Line numbers before it
 * @param {number[]} after - Line numbers after it
 * @returns {Record<string, unknown>} The match as the op returns it
 */
const match = (n, before, after) => ({ file: 'f.txt', ...ln(n), before: before.map(ln), after: after.map(ln) });

/**
 * @param {Record<string, unknown>[]} matches - The op's matches
 * @returns {string} What the model receives in content mode
 */
const content = (matches) => formatGrepResults(
  /** @type {import('../context-items/search-context-item.js').SearchResult} */ (/** @type {unknown} */ ({ matches, matchCount: matches.length, fileCount: 1 })),
  { pattern: 'l', output_mode: 'content' });

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<TestResult>} Aggregated test results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label - Case name
   * @param {() => void} fn - Case body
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

  /**
   * @param {string} got - Formatted output
   * @param {string[]} want - Expected lines after the file header
   */
  const expectLines = (got, want) => {
    const expected = ['f.txt:', ...want].join('\n');
    assert(got === expected, `expected\n${expected}\ngot\n${got}`);
  };

  run('overlapping context is printed once', () => {
    expectLines(content([match(3, [2], [4]), match(5, [4], [6])]), ['2- l2', '3: l3', '4- l4', '5: l5', '6- l6']);
  });

  run('runs that are not adjacent are separated by --', () => {
    expectLines(content([match(2, [1], [3]), match(10, [9], [11])]), ['1- l1', '2: l2', '3- l3', '--', '9- l9', '10: l10', '11- l11']);
  });

  run('a match inside another match\'s context is shown as a match', () => {
    expectLines(content([match(3, [], [4]), match(4, [3], [])]), ['3: l3', '4: l4']);
  });

  run('without context the output is unchanged', () => {
    expectLines(content([{ file: 'f.txt', ...ln(3) }, { file: 'f.txt', ...ln(9) }]), ['3: l3', '9: l9']);
  });

  return { passed, failed, errors };
}
