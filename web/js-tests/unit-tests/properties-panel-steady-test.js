//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The properties panel leaves a selected item's DOM alone while the rest of
 * the conversation changes.
 *
 * The panel observes the whole thread (`observeDeep`), so every change in the
 * conversation — each streamed batch of a turn running beside the selection —
 * reaches whatever item it is showing, and each renderer must tell its own
 * changes from the rest. One that redraws anyway costs the reader their scroll
 * position and selection several times a second, which looks like a panel that
 * will not scroll and is hard to pin on anything from a report.
 *
 * A real Y.Doc and a real panel: each kind of item is selected in turn, the
 * panel is left to settle, then unrelated items are inserted, streamed into and
 * deleted, and a MutationObserver over the panel must record nothing. Item text
 * holds no paths or code, so no asynchronous decoration lands mid-measurement.
 * @module unit-tests/properties-panel-steady-test
 */

import '../../js/components/properties-panel.js';
import * as Y from '../../js/vendor/yjs.mjs';
import { TOOL_STATES } from '../../sdk/lib/message.js';
import { assert } from '../utilities/test-helpers.js';

/**
 * A Y.Map item built from plain fields.
 * @param {Record<string, unknown>} fields - Field values keyed by name.
 * @returns {Y.Map} The item, not yet in a doc.
 */
function yItem(fields) {
  const m = new Y.Map();
  for (const [k, v] of Object.entries(fields)) m.set(k, v);
  return m;
}

/**
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated test results.
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:600px;height:600px;';
  document.body.appendChild(host);

  // One item of each kind the panel draws through a different path, all at
  // rest: a turn that has finished is the one a reader scrolls.
  /** @type {Array<[string, Record<string, unknown>]>} */
  const kinds = [
    ['user message', { itemId: 'u1', type: 'user', content: 'A question about the panel' }],
    ['assistant message', { itemId: 'a1', type: 'assistant', content: 'A plain answer in a few words' }],
    ['thinking block', { itemId: 'k1', type: 'thinking', content: 'Some plain reasoning' }],
    ['error', { itemId: 'e1', type: 'error', content: 'Something went wrong' }],
    ['finished tool call', {
      itemId: 't1', type: 'tool-action', toolName: 'no_such_tool', toolUseId: 'tu1',
      state: TOOL_STATES.COMPLETED, toolInput: { value: 1 },
      result: { content: 'plain output', isError: false },
    }],
    ['fold', {
      itemId: 'f1', type: 'thread', foldedBy: 'fresh_context', goal: 'Fresh context',
      result: 'A note to self, in plain words',
    }],
  ];

  const doc = new Y.Doc();
  /** @type {Y.Array} */
  const items = doc.getArray('items');
  doc.transact(() => {
    for (const [, fields] of kinds) {
      const m = yItem(fields);
      items.push([m]);
      if (fields.type === 'thread') m.set('items', new Y.Array());
    }
  });

  const conversation = { id: 'steady', toolActionClass: () => null };
  const thread = {
    container: items,
    get items() { return items.toArray(); },
    pendingItems: [],
    threadItemId: null,
    conversation,
    findIndexByItemId: (/** @type {string} */ id) => items.toArray().findIndex((/** @type {any} */ i) => i.get('itemId') === id),
    getContextItem: () => null,
  };

  const panel = /** @type {any} */ (document.createElement('properties-panel'));
  host.appendChild(panel);
  panel.setConversation(conversation);
  panel.setMessageThread(thread);
  const content = /** @type {Element} */ (panel.querySelector('properties-panel-content'));

  // The changes a turn running elsewhere makes: a new item, streamed into a
  // batch at a time, a status field beside it, and an unrelated delete.
  const unrelatedChanges = () => {
    const streaming = yItem({ itemId: 'live', type: 'assistant', content: '' });
    const doomed = yItem({ itemId: 'doomed', type: 'user', content: 'gone soon' });
    items.push([streaming, doomed]);
    for (let i = 1; i <= 5; i++) {
      streaming.set('content', 'word '.repeat(i * 3));
      streaming.set('outputTokens', i * 10);
    }
    items.delete(items.toArray().indexOf(doomed), 1);
    items.delete(items.toArray().indexOf(streaming), 1);
  };

  for (const [label, fields] of kinds) {
    try {
      panel.selectItem(fields.itemId);
      assert(!!content.querySelector('properties-panel-section'), `${label}: the panel drew nothing`);
      // Let whatever the first render deferred land before measuring.
      await new Promise((r) => setTimeout(r, 0));

      const observer = new MutationObserver(() => {});
      observer.observe(content, { childList: true, subtree: true, characterData: true, attributes: true });
      unrelatedChanges();
      const records = observer.takeRecords();
      observer.disconnect();

      const touched = records.map((r) => `${r.type} on <${/** @type {Element} */ (r.target).nodeName?.toLowerCase()}>`);
      assert(records.length === 0,
        `${label}: unrelated doc changes rewrote the panel ${records.length} time(s): ${[...new Set(touched)].join(', ')}`);
      assert(panel.getSelectedItemId() === fields.itemId, `${label}: the selection moved`);
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  host.remove();
  return { passed, failed, errors };
}
