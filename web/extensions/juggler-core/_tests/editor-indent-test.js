//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The File pin editor's indentation guess: what Tab and auto-indent write in a
 * file. A wrong guess is silent until it breaks something — spaces in a
 * Makefile recipe, a two-space step in a four-space Python block — so each
 * shape of file it must read is pinned here.
 * @module _tests/editor-indent-test
 */

import { detectIndentation, formatIndentation, parseIndentation } from '../lib/editor-indent.js';
import { assert } from '../../../js-tests/utilities/test-helpers.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed Number of passing assertions.
 * @property {number} failed Number of failing assertions.
 * @property {string[]} errors Collected error messages.
 */

/**
 * Run editor indentation tests.
 * @returns {Promise<TestResult>} Test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test label.
   * @param {() => void} fn - Test body.
   */
  function test(name, fn) {
    try {
      fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  /**
   * @param {string} text - A file.
   * @param {string} language - Its language.
   * @returns {string} The guess, as `tabs:4/detected`.
   */
  const guess = (text, language) => {
    const found = detectIndentation(text, language);
    return `${formatIndentation(found)}/${found.detected ? 'detected' : 'default'}`;
  };

  test('a tab-indented file is read as tabs, whatever its language says', () => {
    const got = guess('func f() {\n\tif x {\n\t\treturn\n\t}\n}\n', 'javascript');
    assert(got === 'tabs:4/detected', `got ${got}`);
  });

  test('the step of a space-indented file is its usual increase, not its usual depth', () => {
    const four = guess('def f():\n    if x:\n        if y:\n            pass\n        z()\n', 'python');
    assert(four === 'spaces:4/detected', `four spaces: got ${four}`);
    const two = guess('a:\n  b:\n    c: 1\n    d: 2\n  e:\n    f: 3\n', 'yaml');
    assert(two === 'spaces:2/detected', `two spaces: got ${two}`);
  });

  test('a block comment\'s one-space stars and blank lines do not outvote the code', () => {
    const text = [
      '/**', ' * One.', ' * Two.', ' * Three.', ' */',
      'function f() {', '    const a = 1;', '', '    if (a) {', '        return a;', '    }', '}',
      'function g() {', '    return 2;', '}', '',
    ].join('\n');
    const got = guess(text, 'javascript');
    assert(got === 'spaces:4/detected', `got ${got}`);
  });

  test('a file with nothing indented takes its language\'s usual indentation', () => {
    assert(guess('all:\n', 'makefile') === 'tabs:4/default', 'a Makefile defaults to tabs, which its recipes need');
    assert(guess('', 'go') === 'tabs:4/default', 'Go defaults to tabs');
    assert(guess('x = 1\n', 'python') === 'spaces:4/default', 'Python defaults to four spaces');
    assert(guess('{}\n', 'json') === 'spaces:2/default', 'JSON defaults to two spaces');
  });

  test('an indentation round-trips through the stored form, and nothing else parses', () => {
    const tabs = parseIndentation('tabs:8');
    assert(tabs?.tabs === true && tabs.size === 8, 'tabs:8');
    const spaces = parseIndentation(formatIndentation({ tabs: false, size: 3 }));
    assert(spaces?.tabs === false && spaces.size === 3, 'spaces:3');
    for (const junk of ['tabs', 'spaces:0', 'spaces:12', 4, null, 'tabs:4 ']) {
      assert(parseIndentation(junk) === null, `${JSON.stringify(junk)} is not an indentation`);
    }
  });

  return { passed, failed, errors };
}
