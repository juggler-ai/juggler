//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * A thread column's chrome stays put while the conversation changes.
 *
 * The tab rebuilds its columns on every change to the conversation — each
 * streamed batch of a running turn — and a thread column is handed a fresh
 * MessageThread wrapper for the same thread each time. Its header (Expand,
 * Copy to new conversation, the Delete buttons) and the composer's permission
 * button must take that as the same thread and leave their DOM alone: a button
 * swapped out several times a second drops keyboard focus and can lose a click
 * whose press and release land on different elements.
 * @module unit-tests/thread-column-steady-test
 */

import {
  initializeRegistries,
  createTestSession,
  createApprovalTestConversation,
  assert
} from '../utilities/test-helpers.js';
import {
  createUserMessage,
  createAssistantMessage,
} from '../../sdk/lib/message.js';
import '../../js/components/conversation-tab.js';

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  await initializeRegistries();

  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:1200px;height:800px;';
  document.body.appendChild(host);

  /** @type {any} */
  let session = null;
  /** @type {any} */
  let conversation = null;

  try {
    session = await createTestSession();
    conversation = await createApprovalTestConversation(session);
    const tab = /** @type {any} */ (document.createElement('conversation-tab'));
    host.appendChild(tab);
    tab.setConversation(conversation);
    tab.setActive();

    // The thread is the last root item, so the root column selects it and
    // opens its column within the same change.
    const root = conversation.rootMessageThread;
    const transact = (/** @type {() => void} */ fn) =>
      conversation._doc.doc.transact(fn, conversation._doc.authorId);
    transact(() => {
      root.addEvent(createUserMessage('Look into it in a thread'));
      root.createSubThread({
        goal: 'Look into it',
        initialItems: [createAssistantMessage('Looking.')],
        extra: { result: 'Looked.' },
      });
    });

    const col = /** @type {any} */ (tab.querySelector('conversation-area.thread-column'));
    assert(!!col, 'test setup: the thread column should be open');
    const header = /** @type {Element} */ (col.querySelector('.thread-column-header'));
    const actions = /** @type {Element} */ (col.querySelector('thread-column-actions'));
    const permissions = /** @type {Element|null} */ (col.querySelector('permission-controls'));
    assert(!!header && !!actions, 'test setup: the thread column should show its header');
    assert(!!actions.querySelector('.properties-panel-delete-btn'), 'test setup: the header should offer Delete');
    assert(!!permissions, 'test setup: the thread column should have permission controls');

    const watch = new MutationObserver(() => {});
    for (const el of [header, actions, /** @type {Element} */ (permissions)]) {
      watch.observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
    }

    // What a turn streaming inside the thread looks like to the tab: a write
    // to one of the thread's items, and the rebuild each change brings.
    const inner = col.getMessageThread().items[0];
    for (let i = 1; i <= 3; i++) {
      transact(() => { inner.set('content', `Looking${'.'.repeat(i + 1)}`); });
      tab._rebuildColumns();
    }

    const records = watch.takeRecords();
    watch.disconnect();
    const where = (/** @type {MutationRecord} */ r) => {
      const t = /** @type {Element} */ (r.target);
      const name = t.nodeType === Node.ELEMENT_NODE ? t.nodeName.toLowerCase() : `#text in ${t.parentElement?.nodeName.toLowerCase()}`;
      const cls = t.nodeType === Node.ELEMENT_NODE && t.className ? `.${String(t.className).split(' ')[0]}` : '';
      return `${r.type} on ${name}${cls}`;
    };
    assert(records.length === 0,
      `rebuilds of an unchanged thread rewrote its column's chrome ${records.length} time(s): ${[...new Set(records.map(where))].join(', ')}`);
    passed++;
  } catch (e) {
    failed++;
    errors.push(e instanceof Error ? e.message : String(e));
  } finally {
    host.remove();
    if (session && conversation) {
      try { await session.deleteConversation(conversation.id, 'thread-column-steady:cleanup'); } catch { /* already gone */ }
    }
  }

  return { passed, failed, errors };
}
