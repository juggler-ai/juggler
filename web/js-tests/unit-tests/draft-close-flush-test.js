//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * @file Test for the quit/close draft-flush handshake.
 *
 * Typing and immediately quitting used to lose the text: it lived only in the
 * textarea until the keystroke debounce fired, and the native shell announced
 * the close without waiting for anything, so termination raced the rescue.
 *
 * The fix has two halves and this pins both:
 *
 *  A. flushDraft() reports which conversation it rescued. The close handler
 *     forces exactly those to disk, so a wrong answer here means either a lost
 *     draft (false negative) or a pointless synchronous write on every open
 *     conversation (false positive).
 *
 *  B. rescue + flushPersistence puts the text on disk *inside* the debounce
 *     window. This is the sequence the close handler runs, asserted the only
 *     way that means anything: destroy the worker and reload from the backend.
 *
 * It also pins the answer to the host: how many conversations could not be
 * confirmed on disk, which is what makes the host ask before a window goes.
 *
 * The debounce is deliberately never allowed to fire — if any assertion here
 * passes because the timer got there first, the test proves nothing.
 * @module unit-tests/draft-close-flush-test
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  waitFor,
} from '../utilities/test-helpers.js';
import workerManager from '../../js/services/worker-manager.js';
import { answerCloseRequest } from '../../js/services/draft-close-flush.js';
import logger from '../utilities/test-logger.js';
import '../../js/components/conversation-tab.js';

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
  container.style.cssText = 'position:absolute;left:0;top:0;width:1400px;height:900px;';
  document.body.appendChild(container);

  try {
    const session = await createTestSession();
    const conversation = await createTestConversation(session);
    const convId = conversation.id;

    const tab = /** @type {any} */ (document.createElement('conversation-tab'));
    container.appendChild(tab);
    tab.setConversation(conversation);
    tab.setActive();

    await waitFor(
      () => !!tab.querySelector('composer-box textarea'),
      { description: 'root composer-box textarea to build' }
    );

    const box = /** @type {any} */ (tab.querySelector('composer-box'));
    if (!box._messageThread) box.setMessageThread(conversation.rootMessageThread);
    const textarea = /** @type {HTMLTextAreaElement} */ (box.querySelector('textarea'));

    // ---- A: an idle composer has nothing to rescue --------------------------
    box.clearInput();
    check(
      box.flushDraft() === null,
      'flushDraft must report nothing rescued when no debounced save is pending; ' +
      'otherwise every quit forces a synchronous disk write per open conversation'
    );

    // ---- B: a composer mid-debounce reports its conversation ----------------
    // Simulate typing: value set plus an armed, NOT-yet-fired debounce. This is
    // exactly the state a fast typist is in when they hit Cmd+Q.
    const typed = 'typed a moment before quitting';
    textarea.value = typed;
    box._scheduleDraftSave(typed);

    const rescued = box.flushDraft();
    check(
      rescued === convId,
      `flushDraft must report the conversation it rescued so the close handler ` +
      `can force it to disk; expected ${JSON.stringify(convId)}, got ${JSON.stringify(rescued)}`
    );

    const draft = conversation.rootMessageThread.draft;
    check(
      !!draft && draft.text === typed,
      `flushDraft must persist the live text to the model without waiting out the ` +
      `debounce; expected ${JSON.stringify(typed)}, got ${JSON.stringify(draft && draft.text)}`
    );

    // ---- C: the rescued draft reaches disk ----------------------------------
    // The rest of the close handler: push the write to the worker, then force
    // the save and wait for the ack. The ack is a real barrier — the worker
    // takes messages serially, so the yjs-sync above is already applied, and
    // the handler saves inline before acking.
    conversation._doc.flushPendingUpdates();
    await workerManager.flushPersistence(convId);

    await workerManager.loader.destroy(conversation);
    session.registry.forget(convId, 'test');
    await session.persistence.load();
    await session.ensureConversationLoaded(convId);

    const reloaded = session.conversations.get(convId);
    if (!reloaded) {
      check(false, 'Conversation did not reload from backend');
    } else {
      const persisted = reloaded.rootMessageThread.draft;
      check(
        !!persisted && persisted.text === typed,
        `A draft rescued at close must survive quit/restart; expected ` +
        `${JSON.stringify(typed)}, got ${JSON.stringify(persisted && persisted.text)}`
      );
    }

    // ---- D: the host is told what could not be saved ------------------------
    // The answer to the close-requested announcement names the conversations
    // whose flush failed or went unanswered, so the host can ask before the
    // window goes; an answer naming none lets it close unasked.
    // A conversation's flush lands, fails (the worker's save failed), or goes
    // unanswered (flushPersistence's own timeout) — the last two both reject.
    /**
     * @param {string} id
     * @returns {Promise<void>}
     */
    const flush = (id) => (id === 'saved'
      ? Promise.resolve()
      : Promise.reject(new Error(id === 'failed' ? 'flush-persistence failed: disk full' : 'flush-persistence timed out')));
    /** @type {string[]} - Each report as "token:unsaved". */
    const reports = [];
    /**
     * @param {string | undefined} token
     * @param {string[]} rescued
     * @returns {Promise<void>}
     */
    const answer = (token, rescued) => answerCloseRequest(token, {
      rescue: () => rescued,
      flush,
      report: async (t, unsaved) => { reports.push(`${t}:${unsaved}`); },
    });

    await answer('7', ['saved', 'failed', 'unanswered']);
    check(
      JSON.stringify(reports) === '["7:2"]',
      `a failed and an unanswered flush must be answered as 2 unsaved under the ` +
      `announcement's token; got ${JSON.stringify(reports)}`
    );

    reports.length = 0;
    await answer('8', ['saved']);
    check(
      JSON.stringify(reports) === '["8:0"]',
      `a close whose flushes all landed must be answered as 0 unsaved; got ${JSON.stringify(reports)}`
    );

    reports.length = 0;
    await answer(undefined, ['failed']);
    check(reports.length === 0, `with no announcement there is no host to answer; got ${JSON.stringify(reports)}`);

    // ---- E: edits to files that were never saved are named too --------------
    // A File pin mid-edit holds work no conversation does. Its copy is kept
    // before the answer goes (edits() does that), and the files are named so
    // the host can ask: the file itself still lacks the edit.
    /** @type {string[]} */
    const answered = [];
    let copiesKept = false;
    await answerCloseRequest('9', {
      rescue: () => [],
      flush,
      edits: async () => { copiesKept = true; return ['idempotency.js']; },
      report: async (t, unsaved, edits) => {
        answered.push(`${t}:${unsaved}:${(edits || []).join(',')}:${copiesKept}`);
      },
    });
    check(
      JSON.stringify(answered) === '["9:0:idempotency.js:true"]',
      `the answer must name the files with unsaved edits, after their copies are kept; got ${JSON.stringify(answered)}`
    );

    // ---- F: the page says it is working until it answers --------------------
    // The host waits on a page only while the page says it is working, so the
    // first word goes the moment the announcement arrives — before the rescue,
    // which a busy page can take a while over — and more follow at the
    // interval the announcement asked for until the answer goes. A flush that
    // lands only after several beats proves they keep coming however long it
    // takes.
    // Whether they stop once it has gone shows in the next announcement's:
    // beats at one interval fire in turn, so a first announcement's still
    // running would come between the second's.
    /** @type {string[]} */
    const order = [];
    /**
     * @param {string} token
     * @returns {Promise<void>}
     */
    const slowAnswer = (token) => {
      let beats = 0;
      /** @type {() => void} */
      let beatsSeen = () => {};
      const severalBeats = new Promise((resolve) => { beatsSeen = () => resolve(undefined); });
      return answerCloseRequest(token, {
        rescue: () => { order.push(`rescue:${token}`); return ['slow']; },
        flush: () => severalBeats,
        alive: (/** @type {string} */ t) => {
          order.push(`alive:${t}`);
          if (++beats === 3) beatsSeen();
        },
        report: async (t) => { order.push(`report:${t}`); },
      }, 1);
    };
    await slowAnswer('10');
    check(order[0] === 'alive:10' && order[1] === 'rescue:10',
      `the first sign of life must go before the rescue; got ${JSON.stringify(order.slice(0, 2))}`);
    check(order.filter((o) => o === 'alive:10').length >= 3 && order[order.length - 1] === 'report:10',
      `signs of life must keep coming until the answer goes; got ${JSON.stringify(order)}`);
    const answeredAt = order.length;
    await slowAnswer('11');
    const after = order.slice(answeredAt);
    check(!after.includes('alive:10'),
      `signs of life must stop once the answer has gone; after it came ${JSON.stringify(after)}`);

    if (failed === 0) {
      logger.info('[draft-close-flush-test] Test PASSED - draft rescued inside the debounce window reached disk');
    }
    return { passed, failed, errors };
  } finally {
    container.remove();
  }
}
