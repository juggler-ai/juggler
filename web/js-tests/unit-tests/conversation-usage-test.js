//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * `getConversationUsage` (`juggler/model`): what an extension is told about a
 * conversation's spend and context.
 *
 * The figures are read from the worker's running totals in the document's
 * metadata and from the newest transaction blob that measured its prompt. What
 * matters is that each "unknown" stays unknown: no reported cost is null, not
 * $0; some unpriced calls make the cost a lower bound; and a round-trip that
 * never measured its prompt is walked past, not read as an empty context.
 * @module unit-tests/conversation-usage-test
 */

import { assert } from '../utilities/test-helpers.js';
import { getConversationUsage } from 'juggler/model';

/**
 * @param {Record<string, any>} fields - The item's fields
 * @returns {{get: (key: string) => any}} A Y.Map-shaped item
 */
const item = (fields) => ({ get: (key) => fields[key] });

/**
 * A stand-in conversation: metadata from a plain object, and a root thread
 * whose round-trips are named by `txnIds`, oldest first.
 * @param {Record<string, unknown>} metadata - Document metadata
 * @param {string[]} txnIds - Round-trips, oldest first
 * @param {number|null} [contextWindow] - The root model's window
 * @returns {any} The conversation
 */
function standIn(metadata, txnIds, contextWindow = 200000) {
  return {
    id: 'CONV_1',
    contextWindow,
    getMetadata: (/** @type {string} */ key) => metadata[key],
    rootMessageThread: {
      items: txnIds.flatMap((txnId, i) => [
        item({ itemId: `U_${i}`, type: 'user', content: 'go', transactionId: txnId }),
        item({ itemId: `A_${i}`, type: 'assistant', content: 'ok', transactionId: txnId }),
      ]),
    },
  };
}

/**
 * A blob loader over a fixed table, recording what it was asked for.
 * @param {Record<string, any>} blobs - Blob per transactionId
 * @returns {{load: (convId: string, txnId: string) => Promise<any>, asked: string[]}} The loader
 */
function blobTable(blobs) {
  /** @type {string[]} */
  const asked = [];
  return {
    asked,
    load: async (_convId, txnId) => { asked.push(txnId); return blobs[txnId] ?? null; },
  };
}

/**
 * Run the conversation-usage tests.
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Test counts and errors
 */
export async function runTests() {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} name - Test case name
   * @param {() => Promise<void>} fn - Test case body
   * @returns {Promise<void>} Resolves once the case has run
   */
  async function test(name, fn) {
    try { await fn(); passed++; }
    catch (e) { failed++; errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
  }

  await test('a reported cost and the newest measured context', async () => {
    const conv = standIn(
      { spendCostNanoUSD: 12_500_000, spendNewInputTokens: 3000, spendOutputTokens: 300 },
      ['txn_1', 'txn_2'],
    );
    // The newest round-trip was stopped before its usage arrived: its blob is
    // an answer with no prompt size, and the older one stands.
    const blobs = blobTable({ txn_1: { inputTokens: 42000, cachedTokens: 40000 }, txn_2: { inputTokens: 0 } });
    const u = await getConversationUsage(conv, blobs.load);
    assert(u.costUSD !== null && Math.abs(u.costUSD - 0.0125) < 1e-12, `costUSD = ${u.costUSD}, want 0.0125`);
    assert(u.costComplete === true, `costComplete = ${u.costComplete}, want true with no unpriced calls`);
    assert(u.newInputTokens === 3000 && u.outputTokens === 300,
      `tokens = (${u.newInputTokens}, ${u.outputTokens}), want (3000, 300)`);
    assert(u.contextTokens === 42000, `contextTokens = ${u.contextTokens}, want 42000 from the older measured round-trip`);
    assert(u.contextApproximate === false, 'a provider-reported prompt size is not approximate');
    assert(u.contextWindow === 200000, `contextWindow = ${u.contextWindow}, want 200000`);
    assert(blobs.asked.join(',') === 'txn_2,txn_1', `blobs read ${blobs.asked.join(',')}, want newest first`);
  });

  await test('unpriced calls make the cost a lower bound', async () => {
    const conv = standIn({ spendCostNanoUSD: 2_000_000_000, spendUnpricedCalls: 2 }, ['txn_1']);
    const u = await getConversationUsage(conv, blobTable({ txn_1: { inputTokens: 1000, inputTokensApproximate: true } }).load);
    assert(u.costUSD === 2, `costUSD = ${u.costUSD}, want 2`);
    assert(u.costComplete === false, 'two unpriced calls must make the total a lower bound');
    assert(u.contextApproximate === true, 'an estimated prompt size must say so');
  });

  await test('no reported cost is unknown, not free', async () => {
    const conv = standIn({ spendNewInputTokens: 5000, spendUnpricedCalls: 4 }, [], null);
    const blobs = blobTable({});
    const u = await getConversationUsage(conv, blobs.load);
    assert(u.costUSD === null, `costUSD = ${u.costUSD}, want null when no provider reported a cost`);
    assert(u.newInputTokens === 5000, `newInputTokens = ${u.newInputTokens}, want 5000`);
    assert(u.contextTokens === null, `contextTokens = ${u.contextTokens}, want null before any round-trip`);
    assert(u.contextWindow === null, `contextWindow = ${u.contextWindow}, want null when unknown`);
    assert(blobs.asked.length === 0, 'a thread with no round-trips reads no blob');
  });

  await test('round-trips a fold left behind do not measure the context', async () => {
    // A fold that kept the recent turns: they stand after it, and their
    // round-trip measured the history the fold took away.
    const conv = standIn({}, ['txn_kept']);
    const tail = conv.rootMessageThread.items;
    const fold = item({ itemId: 'FOLD', type: 'thread', boundedCompaction: true, tailTxnIds: ['txn_kept'] });
    conv.rootMessageThread.items = [fold, ...tail];
    const blobs = blobTable({ txn_kept: { inputTokens: 900000 }, txn_next: { inputTokens: 30000 } });
    let u = await getConversationUsage(conv, blobs.load);
    assert(u.contextTokens === null, `contextTokens = ${u.contextTokens}, want null until a call after the fold measures`);

    conv.rootMessageThread.items = [fold, ...tail,
      item({ itemId: 'U_next', type: 'user', content: 'go', transactionId: 'txn_next' }),
      item({ itemId: 'A_next', type: 'assistant', content: 'ok', transactionId: 'txn_next' })];
    u = await getConversationUsage(conv, blobs.load);
    assert(u.contextTokens === 30000, `contextTokens = ${u.contextTokens}, want 30000 from the call after the fold`);
  });

  await test('anything but a conversation is refused', async () => {
    let threw = false;
    try { await getConversationUsage(/** @type {any} */ ('CONV_1')); } catch { threw = true; }
    assert(threw, 'an id is not a conversation; the call must say so rather than answer with zeros');
  });

  return { passed, failed, errors };
}
