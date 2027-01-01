//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Jump-to-attention must land on the approval wherever it is parked.
 *
 * The approval that needs the user is often in a sub-thread, and the columns on
 * screen are whatever the user last looked at — a different sub-thread, or an
 * item's properties. Two things have to happen for the jump to be any use:
 *
 *  1. The column chain is rebuilt to lead to the approval: its thread opens and
 *     the approval is selected there, replacing whatever was open.
 *  2. That column is scrolled into view horizontally. Selecting the approval in
 *     a column that sits off to the right gives it the keyboard but leaves the
 *     user looking at something else.
 *
 * The horizontal move is observed by recording which column
 * `_scrollToActiveColumn` was asked to bring into view: the real scroll is a
 * smooth scroll a frame later, which a hidden pool window may never paint.
 * @module unit-tests/jump-to-attention-reveal-test
 */

import {
  initializeRegistries,
  createTestSession,
  createApprovalTestConversation,
  waitFor,
  assert
} from '../utilities/test-helpers.js';
import {
  createUserMessage,
  createAssistantMessage,
  createToolActionMessage,
  TOOL_STATES
} from '../../sdk/lib/message.js';
import { transcriptModePref, setTranscriptMode } from '../../js/utils/tool-grouping-pref.js';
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

  const container = document.createElement('div');
  container.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:1200px;height:800px;';
  document.body.appendChild(container);

  /** @type {any} */
  let conversation = null;
  /** @type {any} */
  let session = null;
  const originalGrouping = transcriptModePref();
  setTranscriptMode('detailed');

  try {
    session = await createTestSession();
    conversation = await createApprovalTestConversation(session);

    const tab = /** @type {any} */ (document.createElement('conversation-tab'));
    container.appendChild(tab);
    tab.setConversation(conversation);
    tab.setActive();

    const root = conversation.rootMessageThread;
    const doc = conversation._doc.doc;
    const author = conversation._doc.authorId;

    // Two sub-threads: one the user is reading, one parked on an approval.
    const approval = createToolActionMessage({
      toolUseId: 'call_jump_reveal',
      toolName: 'write',
      toolInput: { file_path: 'answer.txt', content: 'hello' },
      state: TOOL_STATES.PENDING
    });
    const finishedRead = createToolActionMessage({
      toolUseId: 'call_jump_reveal_read',
      toolName: 'read',
      toolInput: { file_path: 'answer.txt' },
      state: TOOL_STATES.COMPLETED
    });
    let reading = '';
    let parked = '';
    doc.transact(() => {
      root.addEvent(createUserMessage('Look into both of these'));
      reading = root.createSubThread({
        goal: 'The one being read',
        initialItems: [createAssistantMessage('Found it.')],
        extra: { result: 'Done.' }
      }).threadId;
      // The finished read before the approval would make a foldable run of two,
      // were the approval not parked on the user.
      parked = root.createSubThread({
        goal: 'The one waiting on you',
        initialItems: [createAssistantMessage('Writing.'), finishedRead, approval]
      }).threadId;
    }, author);
    const approvalId = /** @type {string} */ (approval.itemId);

    /** @type {HTMLElement[]} */
    const scrolledTo = [];
    const realScroll = tab._scrollToActiveColumn.bind(tab);
    tab._scrollToActiveColumn = () => {
      scrolledTo.push(tab._columns[tab._selection.activeColumnIndex]);
      realScroll();
    };

    /** @returns {any} The thread column holding the parked approval, if open. */
    const parkedColumn = () => Array.from(tab.querySelectorAll('conversation-area.thread-column'))
      .find((/** @type {any} */ col) => col.getMessageThread?.()?.threadItemId === parked);

    // --- Another sub-thread is open: the jump must open the parked one ---
    tab.openThread(reading);
    assert(!parkedColumn(), 'test setup: only the sub-thread being read should be open');
    scrolledTo.length = 0;

    tab.revealAttention(true);

    const col = parkedColumn();
    assert(!!col,
      'jump-to-attention must open the sub-thread holding the approval, but the ' +
      'open thread columns are ' + JSON.stringify(
        Array.from(tab.querySelectorAll('conversation-area.thread-column'))
          .map((/** @type {any} */ c) => c.getMessageThread?.()?.threadItemId)));
    assert(col.getSelectedItemId() === approvalId,
      `the approval must be selected in its column, got ${col.getSelectedItemId()}`);
    assert(scrolledTo.includes(col),
      'the column holding the approval must be scrolled into view');

    // --- The parked thread is already open: the jump must still scroll to it ---
    scrolledTo.length = 0;
    tab.revealAttention(true);
    assert(scrolledTo.includes(parkedColumn()),
      'with the approval already selected, jump-to-attention must still scroll its ' +
      'column into view — it may be off screen');

    // --- Grouped: the approval never folds, so the jump lands on it in its thread ---
    setTranscriptMode('grouped');
    tab.openThread(reading);
    scrolledTo.length = 0;

    tab.revealAttention(true);

    assert(!Array.from(tab.querySelectorAll('conversation-area')).some((/** @type {any} */ c) => c.isGroupColumn),
      'an approval stands out of its tool run, so no group column opens to reach it');
    const groupedCol = parkedColumn();
    assert(!!groupedCol && groupedCol.getSelectedItemId() === approvalId,
      `the approval must be selected in its own thread column, got ${groupedCol?.getSelectedItemId()}`);
    assert(scrolledTo.includes(groupedCol),
      'the column holding the approval must be scrolled into view');

    // --- A first showing syncs its columns a task later: the reveal waits ---
    // ⌘J switches and reveals in one go, and a tab shown for the first time has
    // no column to aim at until its deferred sync runs. The reveal must land
    // when the columns arrive, however long that sync takes — so frames are
    // withheld here, as a hidden or backgrounded window withholds them, to
    // prove it waits on the sync and not on some number of frames.
    tab.remove();
    const realRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
    try {
      /**
       * @param {string[]} revealed - Collects the ids the tab is asked to reveal.
       * @returns {any} A hidden tab on the conversation.
       */
      const freshTab = (revealed) => {
        const fresh = /** @type {any} */ (document.createElement('conversation-tab'));
        container.appendChild(fresh);
        fresh.setConversation(conversation);
        const realRevealItem = fresh.revealItem.bind(fresh);
        fresh.revealItem = (/** @type {string} */ id) => { revealed.push(id); return realRevealItem(id); };
        return fresh;
      };

      /** @type {string[]} */
      const revealed = [];
      const fresh = freshTab(revealed);
      fresh.setActive();
      assert(!fresh._columns[0], 'test setup: a first showing should defer its columns');
      fresh.revealAttention(true);
      await waitFor(() => fresh.shown, { description: 'the first showing to sync its columns' });
      assert(JSON.stringify(revealed) === JSON.stringify([approvalId]),
        `a reveal asked before the columns existed must land once they do, got ${JSON.stringify(revealed)}`);
      fresh.remove();

      // Hidden before its columns arrive: the reveal was for that showing, and
      // a later one must not replay it.
      /** @type {string[]} */
      const dropped = [];
      const left = freshTab(dropped);
      left.setActive();
      left.revealAttention(true);
      left.setHidden();
      left.setActive();
      await waitFor(() => left.shown, { description: 'the second showing to sync its columns' });
      assert(dropped.length === 0,
        `a reveal the user left before it landed was replayed on a later showing: ${JSON.stringify(dropped)}`);
      left.remove();
    } finally {
      window.requestAnimationFrame = realRaf;
    }

    passed = 1;
  } catch (e) {
    failed = 1;
    errors.push(e instanceof Error ? e.message : String(e));
  } finally {
    // Awaited: a lane that loads before the restore reaches the server reads the
    // value set above and keeps it, folding every tool run it draws.
    await setTranscriptMode(originalGrouping);
    container.remove();
    if (conversation && session) {
      try {
        await session.deleteConversation(conversation.id, 'jump-to-attention-reveal:cleanup');
      } catch { /* cleanup is best-effort; the suite's leak check reports the rest */ }
    }
  }

  return { passed, failed, errors };
}
