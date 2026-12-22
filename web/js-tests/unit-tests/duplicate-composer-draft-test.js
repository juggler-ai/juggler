//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Two composer boxes bound to the same thread — the root column's and the
 * hidden one of a group column, which shares its parent's thread — must not
 * overwrite each other's draft when both are flushed, as parking a tab and the
 * quit handshake do. A box writes only text it holds that the draft does not:
 * one that has only ever shown the restored draft writes nothing.
 * @module unit-tests/duplicate-composer-draft-test
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
} from '../utilities/test-helpers.js';
import '../../js/components/composer.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated results.
 */
export async function runTests() {
  await initializeRegistries();

  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  /**
   * @param {boolean} cond
   * @param {string} msg
   */
  const check = (cond, msg) => {
    if (cond) { passed++; } else { failed++; errors.push(msg); }
  };

  const container = document.createElement('div');
  document.body.appendChild(container);

  try {
    const session = await createTestSession();
    const conversation = await createTestConversation(session);
    const thread = conversation.rootMessageThread;

    const makeBox = () => {
      const box = /** @type {any} */ (document.createElement('composer-box'));
      container.appendChild(box);
      box.setSession(session);
      box.setConversation(conversation);
      box.setMessageThread(thread);
      return box;
    };
    const typed = makeBox();
    const hidden = makeBox();
    const typedArea = /** @type {HTMLTextAreaElement} */ (typed.querySelector('textarea'));

    // Typed into one box, still inside the debounce; both flushed in DOM order
    // as setHidden does, the untouched box last.
    typedArea.value = 'typed into the visible box';
    typedArea.dispatchEvent(new Event('input', { bubbles: true }));
    typed.flushDraft();
    hidden.flushDraft();
    check(thread.draft.text === 'typed into the visible box',
      `an untouched box flushed after the typed one must not overwrite its draft; got ${JSON.stringify(thread.draft.text)}`);

    // The other order, and with the typed box's save already done.
    hidden.flushDraft();
    typed.flushDraft();
    check(thread.draft.text === 'typed into the visible box',
      `repeated flushes must leave the typed draft; got ${JSON.stringify(thread.draft.text)}`);

    // Text set without an input event (history navigation, a restored message)
    // is still the box's unsaved text, and its flush must save it.
    typed.setText('set programmatically');
    hidden.flushDraft();
    typed.flushDraft();
    check(thread.draft.text === 'set programmatically',
      `a programmatic set must be saved by its box's flush; got ${JSON.stringify(thread.draft.text)}`);

    // Emptying the box by hand is a change the flush saves.
    typedArea.value = '';
    typed.flushDraft();
    check(thread.draft.text === '',
      `a box emptied by hand must save the empty draft; got ${JSON.stringify(thread.draft.text)}`);
  } catch (e) {
    failed++;
    errors.push(e instanceof Error ? (e.stack || e.message) : String(e));
  } finally {
    container.remove();
  }

  return { passed, failed, errors };
}
