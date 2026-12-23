//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The row of a question a provider put to the user mid-turn (a `provider-ask`
 * item — an ACP agent asking permission to act). While it is pending it offers
 * the agent's own options, and the one clicked is what the worker hands back to
 * the agent: the option's id, written through MessageThread.answerProviderAsk.
 * Once answered it says what was chosen and offers nothing.
 * @module unit-tests/provider-ask-test
 */

import { assert } from '../utilities/test-helpers.js';
import {
  buildElementMap,
  identifyElementsToKeep,
  removeDeletedElements,
  positionElements,
} from '../../js/components/conversation-area-rendering.js';
import { hasPendingApprovalInTree } from '../../js/model/thread-navigation.js';

/**
 * A plain-object stand-in for a conversation item Y.Map.
 * @param {Record<string, any>} fields - The item's fields
 * @returns {{get: (key: string) => any}} A Y.Map-shaped item
 */
function item(fields) {
  return { get: (key) => fields[key] };
}

const ASK = {
  title: 'rm -rf build',
  kind: 'execute',
  agent: 'Antigravity',
  options: [
    { id: 'opt-allow', label: 'Allow once', kind: 'allow_once' },
    { id: 'opt-reject', label: 'Reject', kind: 'reject_once' },
  ],
};

/**
 * @param {string} state - The question's state
 * @param {string} [answer] - The option chosen
 * @returns {{get: (key: string) => any}} A provider-ask item
 */
function askItem(state, answer) {
  return item({ itemId: 'ASK_1', type: 'provider-ask', state, approvalResponse: answer, data: JSON.stringify(ASK) });
}

/**
 * Mount a message list and render items into it, as the conversation area does.
 * @returns {{list: HTMLElement, render: (items: any[]) => void, teardown: () => void}} The list
 */
function mountList() {
  const list = document.createElement('div');
  const anchor = document.createElement('div');
  anchor.className = 'thread-result-final';
  list.appendChild(anchor);
  document.body.appendChild(list);
  return {
    list,
    render(items) {
      const current = buildElementMap(list);
      removeDeletedElements(current, identifyElementsToKeep(items, current));
      positionElements(null, list, anchor, items, current);
    },
    teardown() { list.remove(); },
  };
}

/**
 * Run the provider question tests.
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Test counts and errors
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test case name
   * @param {() => void} fn - Test case body
   */
  function test(name, fn) {
    try { fn(); passed++; } catch (e) { failed++; errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
  }

  test('a pending question offers the agent\'s options, and the one clicked is the answer', () => {
    const { list, render, teardown } = mountList();
    try {
      render([askItem('pending')]);
      const row = /** @type {any} */ (list.querySelector('provider-ask-message[message-id="ASK_1"]'));
      assert(!!row, 'a provider-ask item must draw a row');
      assert(row.textContent.includes('rm -rf build') && row.textContent.includes('Antigravity'),
        `the row must say who asks for what, got "${row.textContent}"`);
      /** @type {Array<[string, string|null]>} */
      const answers = [];
      row._getMessageThread = () => ({ answerProviderAsk: (/** @type {string} */ id, /** @type {string|null} */ opt) => { answers.push([id, opt]); return true; } });
      const buttons = [...row.querySelectorAll('.action-confirmation-button')];
      assert(buttons.length === 2, `want the agent's two options, got ${buttons.length}`);
      const allow = /** @type {HTMLElement} */ (buttons.find((b) => b.textContent?.includes('Allow once')));
      assert(!!allow, 'the agent\'s own label must be on its button');
      allow.click();
      const [first] = answers;
      assert(answers.length === 1 && first?.[0] === 'ASK_1' && first?.[1] === 'opt-allow',
        `the click must answer with the option's id, got ${JSON.stringify(answers)}`);
    } finally {
      teardown();
    }
  });

  test('an answered question says what was chosen and offers nothing', () => {
    const { list, render, teardown } = mountList();
    try {
      render([askItem('pending')]);
      render([askItem('completed', 'opt-allow')]);
      const row = /** @type {HTMLElement} */ (list.querySelector('provider-ask-message'));
      assert(row.querySelectorAll('.action-confirmation-button').length === 0, 'an answered question still offers buttons');
      assert(row.textContent?.includes('Allow once') ?? false, `the row must say what was chosen, got "${row.textContent}"`);
    } finally {
      teardown();
    }
  });

  // A question Juggler's rules ruled on carries Juggler's own approval buttons
  // (approvalOptions, as its own call's would), which stand in for the
  // agent's: the click answers with the button and the grant it promises.
  const BUTTONS = [
    { label: 'Yes', value: 'yes', style: 'primary' },
    { label: 'Yes + Don\'t Ask Again', value: 'yes-always:0', style: 'primary-always', pattern: 'rm *', itemType: 'execute', rules: [{ kind: 'glob', value: 'rm *' }] },
    { label: 'No', value: 'no', style: 'secondary' },
  ];
  /**
   * @param {string} state - The question's state
   * @param {string} [answer] - The button chosen
   * @returns {{get: (key: string) => any}} A provider-ask item with Juggler's buttons
   */
  const ruledItem = (state, answer) => item({ itemId: 'ASK_1', type: 'provider-ask', state, approvalResponse: answer, data: JSON.stringify(ASK), approvalOptions: BUTTONS });

  test('a question the rules ruled on offers Juggler\'s buttons, and the one clicked is the answer with its grant', () => {
    const { list, render, teardown } = mountList();
    try {
      render([ruledItem('pending')]);
      const row = /** @type {any} */ (list.querySelector('provider-ask-message[message-id="ASK_1"]'));
      /** @type {any[]} */
      const answers = [];
      row._getMessageThread = () => ({ answerProviderAsk: (/** @type {any[]} */ ...args) => { answers.push(args); return true; } });
      const buttons = [...row.querySelectorAll('.action-confirmation-button')];
      assert(buttons.length === 3, `want Juggler's three buttons, got ${buttons.length}: ${buttons.map((b) => b.textContent).join(' | ')}`);
      const always = /** @type {HTMLElement} */ (buttons.find((b) => b.textContent?.includes('Don\'t Ask Again')));
      assert(!!always, 'Juggler\'s "don\'t ask again" must be offered');
      always.click();
      const [first] = answers;
      assert(answers.length === 1 && first?.[0] === 'ASK_1' && first?.[1] === 'yes-always:0' && first?.[2]?.rules?.[0]?.value === 'rm *',
        `the click must answer with the button and its grant, got ${JSON.stringify(answers)}`);
    } finally {
      teardown();
    }
  });

  test('a question answered with Juggler\'s button says which', () => {
    const { list, render, teardown } = mountList();
    try {
      render([ruledItem('completed', 'yes-always:0')]);
      const row = /** @type {HTMLElement} */ (list.querySelector('provider-ask-message'));
      assert(row.textContent?.includes('Don\'t Ask Again') ?? false, `the row must say what was chosen, got "${row.textContent}"`);
    } finally {
      teardown();
    }
  });

  test('a pending question needs the user, an answered one does not', () => {
    assert(hasPendingApprovalInTree([askItem('pending')]), 'a pending question must light the "waiting on you" route');
    assert(!hasPendingApprovalInTree([askItem('completed', 'opt-allow')]), 'an answered question still needs the user');
    assert(hasPendingApprovalInTree([item({ type: 'thread', items: [askItem('pending')] })]),
      'a question in a sub-thread must reach its ancestors');
  });

  return { passed, failed, errors };
}
