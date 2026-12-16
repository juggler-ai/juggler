//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Help action tests — how a `juggler:` link reads, and that every kind is
 * carried out by opening, showing or drafting, never by sending.
 * @module _tests/help-actions-test
 */

import { parseAction, runAction } from '../lib/help-actions.js';
import { assert } from '../../../js-tests/utilities/test-helpers.js';

/** Each link, and what it reads as (null: not an action link). */
const TABLE = /** @type {Array<[string, any]>} */ ([
  ['juggler:settings/providers', { kind: 'settings', tab: 'providers', query: {} }],
  ['juggler:settings/commands?new=review', { kind: 'settings', tab: 'commands', query: { new: 'review' } }],
  ['juggler:pin/memory', { kind: 'pin', type: 'memory', config: {} }],
  ['juggler:pin/file?path=README.md', { kind: 'pin', type: 'file', config: { path: 'README.md' } }],
  ['juggler:draft?text=Explain%20this%20project.', { kind: 'draft', text: 'Explain this project.' }],
  ['juggler:command/compact', { kind: 'command', id: 'compact' }],
  ['juggler:show/strategy-picker', { kind: 'show', anchor: 'strategy-picker' }],
  ['juggler:help/hand-off', { kind: 'help', topic: 'hand-off', section: '' }],
  ['juggler:help/hand-off#more-with-hand-offs', { kind: 'help', topic: 'hand-off', section: 'more-with-hand-offs' }],
  ['https://example.com', null],
  ['juggler:', null],
  ['juggler:draft', null],
  ['juggler:draft?text=%20', null],
  ['juggler:send/hello', null],
  ['juggler:settings/', null],
  ['juggler:settings/Providers', null],
  ['juggler:command/compact/now', null],
  ['juggler:command/compact?run=1', null],
  ['juggler:show/composer?x=1', null],
  ['juggler:help/hand-off#Bad Section', null],
]);

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name
   * @param {() => Promise<void>|void} fn
   */
  async function test(name, fn) {
    try {
      await fn();
      passed++;
    } catch (/** @type {any} */ e) {
      failed++;
      errors.push(`${name}: ${e.message}`);
    }
  }

  await test('links read as the table says', () => {
    const wrong = TABLE.filter(([href, want]) => JSON.stringify(parseAction(href)) !== JSON.stringify(want))
      .map(([href, want]) => `${href}: got ${JSON.stringify(parseAction(href))}, want ${JSON.stringify(want)}`);
    assert(wrong.length === 0, wrong.join('\n'));
  });

  await test('each kind opens, shows or drafts, and a command is drafted', async () => {
    /** @type {string[]} */
    const calls = [];
    const app = {
      openSettings: (/** @type {string} */ tab, /** @type {any} */ o) => { calls.push(`settings ${tab} ${JSON.stringify(o ?? null)}`); return true; },
      draft: async (/** @type {string} */ text) => { calls.push(`draft ${text}`); return { drafted: true }; },
      spotlight: (/** @type {string} */ a) => { calls.push(`show ${a}`); return false; },
      openPin: async (/** @type {string} */ type) => { calls.push(`pin ${type}`); return true; },
    };
    const go = (/** @type {string} */ topic, /** @type {string} */ section) => { calls.push(`help ${topic}#${section}`); return true; };
    for (const [, want] of TABLE) {
      if (want) await runAction(want, { app: /** @type {any} */ (app), go });
    }
    const expected = [
      'settings providers null', 'settings commands {"newCommand":{"name":"review"}}', 'pin memory', 'pin file',
      'draft Explain this project.', 'draft /compact ', 'show strategy-picker', 'help hand-off#', 'help hand-off#more-with-hand-offs',
    ];
    assert(JSON.stringify(calls) === JSON.stringify(expected), `got ${JSON.stringify(calls)}`);
    assert(await runAction({ kind: 'show', anchor: 'composer' }, { app: /** @type {any} */ (app), go }) === false,
      'a control not on screen was reported as shown');
    assert(await runAction({ kind: 'pin', type: 'memory', config: {} }, { app: undefined, go }) === false,
      'with no app service, an action claimed to have happened');
  });

  return { passed, failed, errors };
}
