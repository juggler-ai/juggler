//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Which Enter chord sends and which starts a new line in the message box.
 *
 * Drives the pure decision (`enterKeyAction`) with the mode passed in, so no
 * test writes the shared preference and the suite can run beside the composer
 * suites that press Enter. The load-bearing cases: Shift+Enter never sends;
 * plain Enter sends only in the default mode; Cmd/Ctrl+Enter always send and
 * Alt+Enter always starts a new line; a touch composer's return key never
 * sends; and an Enter that belongs to an input method never does anything.
 * @module unit-tests/enter-key-test
 */

import { assert } from '../utilities/test-helpers.js';
import { ENTER_KEY_MODES, enterKeyAction, enterKeyBindings } from '../../js/services/enter-key.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * @param {Partial<KeyboardEventInit>} init - Event fields.
 * @returns {KeyboardEvent} An Enter keydown with those modifiers.
 */
function enter(init = {}) {
  return new KeyboardEvent('keydown', { key: 'Enter', ...init });
}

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

  run('the default mode: Enter sends, Shift+Enter is left to the textarea', () => {
    const opts = { touch: false, mode: 'enter' };
    assert(enterKeyAction(enter(), opts) === 'send', 'Enter should send');
    assert(enterKeyAction(enter({ shiftKey: true }), opts) === null, 'Shift+Enter should insert the textarea\u2019s own newline');
  });

  run('the newline mode: Enter and Shift+Enter both start a new line', () => {
    const opts = { touch: false, mode: 'mod-enter' };
    assert(enterKeyAction(enter(), opts) === null, 'Enter should insert the textarea\u2019s own newline');
    // Every other chat app's newline chord: under the mode chosen to avoid
    // accidental sends, it must never be the one that sends.
    assert(enterKeyAction(enter({ shiftKey: true }), opts) === null, 'Shift+Enter should insert the textarea\u2019s own newline');
  });

  run('a keydown that belongs to an input method is left to it, whatever the chord', () => {
    for (const id of ENTER_KEY_MODES) {
      for (const touch of [false, true]) {
        for (const mods of [{}, { shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
          const opts = { touch, mode: id };
          assert(enterKeyAction(enter({ isComposing: true, ...mods }), opts) === null,
            `a composing Enter (${JSON.stringify(mods)}) under ${id}, touch=${touch}`);
          // WebKit delivers the Enter that commits a composition after
          // compositionend: isComposing is false, and only keyCode 229 says so.
          const commit = enter(mods);
          Object.defineProperty(commit, 'keyCode', { value: 229 });
          assert(enterKeyAction(commit, opts) === null,
            `a committing Enter (keyCode 229, ${JSON.stringify(mods)}) under ${id}, touch=${touch}`);
        }
      }
    }
  });

  run('Cmd+Enter and Ctrl+Enter send under every mode, touch included', () => {
    for (const id of ENTER_KEY_MODES) {
      for (const touch of [false, true]) {
        for (const shiftKey of [false, true]) {
          const opts = { touch, mode: id };
          assert(enterKeyAction(enter({ metaKey: true, shiftKey }), opts) === 'send', `Cmd+Enter under ${id}, touch=${touch}`);
          assert(enterKeyAction(enter({ ctrlKey: true, shiftKey }), opts) === 'send', `Ctrl+Enter under ${id}, touch=${touch}`);
        }
      }
    }
  });

  run('Alt+Enter starts a new line under every mode, even with Cmd or Ctrl held', () => {
    for (const id of ENTER_KEY_MODES) {
      for (const touch of [false, true]) {
        for (const shiftKey of [false, true]) {
          const opts = { touch, mode: id };
          assert(enterKeyAction(enter({ altKey: true, shiftKey }), opts) === 'newline', `Alt+Enter under ${id}`);
          assert(enterKeyAction(enter({ altKey: true, metaKey: true, shiftKey }), opts) === 'newline',
            `Alt+Cmd+Enter under ${id} should take the side that sends nothing`);
        }
      }
    }
  });

  run('a touch composer\u2019s return key never sends, whatever the mode', () => {
    for (const id of ENTER_KEY_MODES) {
      const opts = { touch: true, mode: id };
      assert(enterKeyAction(enter(), opts) === 'newline', `touch Enter under ${id} should start a new line`);
      assert(enterKeyAction(enter({ shiftKey: true }), opts) === null, `touch Shift+Enter under ${id} should not send`);
    }
  });

  run('other keys are not the decision\u2019s business', () => {
    const e = new KeyboardEvent('keydown', { key: 'a' });
    assert(enterKeyAction(e, { touch: false, mode: 'enter' }) === null, 'a letter should be left alone');
  });

  run('an unknown mode falls back to the default', () => {
    assert(enterKeyAction(enter(), { touch: false, mode: 'bogus' }) === 'send', 'Enter should send');
  });

  run('the bindings the hint and the settings row name agree with the decision', () => {
    for (const id of ENTER_KEY_MODES) {
      const { send, newline } = enterKeyBindings(id);
      const opts = { touch: false, mode: id };
      /**
       * @param {{shift?: boolean, mod?: boolean}} b - A named chord.
       * @returns {KeyboardEvent} That chord's keydown.
       */
      const press = (b) => enter({ shiftKey: !!b.shift, metaKey: !!b.mod });
      assert(enterKeyAction(press(send), opts) === 'send', `the named send chord sends under ${id}`);
      assert(enterKeyAction(press(newline), opts) !== 'send', `the named newline chord doesn\u2019t send under ${id}`);
    }
  });

  return { passed, failed, errors };
}
