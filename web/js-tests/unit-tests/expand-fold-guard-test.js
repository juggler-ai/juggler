//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Expand into parent never trades a tile for nothing.
 *
 * Expand splices a thread's items up and drops the tile. A thread with no items
 * to splice would make that a plain delete: the tile goes, nothing replaces it,
 * and whatever the tile itself carried goes with it. A compaction fold reaches
 * a related shape — a re-fold nests a stub for a prior fold (goal + result, no
 * items), whose summary stands for a transcript kept elsewhere. Expanding the
 * fold holding the stub drops the stub and makes the fold it names live again;
 * a lone item-less tile is refused outright.
 * @module unit-tests/expand-fold-guard-test
 */

import {
  assert,
  initializeRegistries,
  createTestSession,
  createTestConversation,
  releaseTestConversation
} from '../utilities/test-helpers.js';

/**
 * Run the expand-into-parent guard suite.
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Counts of passed/failed checks and any error messages.
 */
export async function runTests() {
  await initializeRegistries();

  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /** @type {any} */
  let session = null;
  /** @type {any} */
  let conversation = null;

  try {
    session = await createTestSession();
    conversation = await createTestConversation(session);
    const root = conversation.rootMessageThread;

    /**
     * @param {string} itemId - The thread's item id.
     * @returns {boolean} Whether a tile with that id is still at the root.
     */
    const tilePresent = (itemId) =>
      root.items.some((/** @type {any} */ it) => it.get?.('itemId') === itemId);

    // An item-less fold: goal + result, no items, the shape of the stub a later
    // fold nests for one it superseded (foldStubLocked, worker/compaction.go) —
    // the `items` key is absent, not empty.
    root.addEvent({
      type: 'thread',
      itemId: 'condensed-fold',
      goal: 'Compacted conversation history',
      boundedCompaction: true,
      result: 'The summary that is now the only record of the folded history.'
    });
    assert(tilePresent('condensed-fold'), 'precondition: the condensed fold is at the root');

    const expanded = conversation.expandThread('condensed-fold');
    assert(expanded === false,
      'expanding a thread with nothing to splice must refuse, not report success');
    passed++;

    assert(tilePresent('condensed-fold'),
      'a thread with no items to splice must keep its tile — expand is not a delete');
    passed++;

    // The guard is about having nothing to give back, not about being a fold:
    // a fold that still holds its transcript expands like any other thread.
    root.addEvent({
      type: 'thread',
      itemId: 'intact-fold',
      goal: 'Compacted conversation history',
      boundedCompaction: true,
      result: 'A summary standing over a transcript that is still here.',
      items: [
        { type: 'user', itemId: 'folded-1', content: 'the original task' },
        { type: 'assistant', itemId: 'folded-2', content: 'on it' }
      ]
    });

    assert(conversation.expandThread('intact-fold') === true,
      'a fold that still holds its transcript must expand');
    passed++;

    assert(!tilePresent('intact-fold'), 'the expanded tile is gone');
    assert(
      root.items.some((/** @type {any} */ it) => it.get?.('content') === 'the original task'),
      'and its folded items are at the root'
    );
    passed++;

    // A fold the model made with fresh_context is reversed by Undo only. Expanded,
    // it would drop the note the model reads from then on and splice back its
    // marker and the accepted call, telling the model a replacement happened
    // that it can see did not.
    root.addEvent({
      type: 'thread',
      itemId: 'handoff-fold',
      goal: 'Handed off',
      boundedCompaction: true,
      handedOff: true,
      result: 'the note',
      items: [
        { type: 'user', itemId: 'handed-1', content: 'the original task' },
        { type: 'assistant', itemId: 'handed-2', content: 'handing off' }
      ]
    });
    assert(conversation.expandThread('handoff-fold') === false,
      'a handoff fold must refuse to expand');
    assert(tilePresent('handoff-fold'), 'and keep its tile');
    passed++;

    // A fold that superseded an earlier one: the earlier fold stands beside it,
    // superseded, and the later fold nests a stub for it. Expanding the later
    // fold must not bring the stub up as a live fold naming one that is still
    // hidden: the stub goes, and the fold it names is live again where it is.
    root.addEvent({
      type: 'thread', itemId: 'prior-fold', goal: 'Compacted conversation history',
      boundedCompaction: true, result: 'first summary', superseded: 'later-fold',
      items: [{ type: 'user', itemId: 'prior-1', content: 'the first task' }]
    });
    root.addEvent({
      type: 'thread', itemId: 'later-fold', goal: 'Compacted conversation history',
      boundedCompaction: true, result: 'second summary',
      items: [
        { type: 'thread', itemId: 'stub-prior', goal: 'Compacted conversation history',
          boundedCompaction: true, result: 'first summary', foldRef: 'prior-fold' },
        { type: 'user', itemId: 'later-1', content: 'the second task' }
      ]
    });
    assert(conversation.expandThread('prior-fold') === false,
      'a superseded fold must refuse to expand: the live fold\'s stub would name nothing');
    assert(conversation.expandThread('later-fold') === true, 'the later fold expands');
    const prior = root.items.find((/** @type {any} */ it) => it.get?.('itemId') === 'prior-fold');
    assert(prior && prior.get('superseded') === undefined,
      'the fold the stub named is live again, in place');
    assert(!root.items.some((/** @type {any} */ it) => it.get?.('foldRef')),
      'no stub comes up into the parent');
    assert(root.items.some((/** @type {any} */ it) => it.get?.('content') === 'the second task'),
      'the rest of the later fold is spliced up');
    passed++;
  } catch (e) {
    failed++;
    errors.push(e instanceof Error ? e.message : String(e));
  } finally {
    if (session && conversation) {
      await releaseTestConversation(session, conversation.id, 'expand-fold-guard test cleanup');
    }
  }

  return { passed, failed, errors };
}
