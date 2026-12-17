//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * What a conversation has spent, and how full its context is — one reading
 * shared by the footer meter and the extension SDK (`juggler/model`'s
 * `getConversationUsage`), so the two cannot disagree.
 *
 * The spend figures are the worker's durable running totals (`worker/spend.go`,
 * the `spend*` keys in SCHEMA.md): every thread and compaction call included,
 * all as the provider reported them. The dollar figure exists only once a
 * provider has reported a cost (OpenRouter does, on every call); it is never
 * priced locally.
 *
 * Context fullness is the prompt size of the thread's most recent round-trip
 * that measured one since its last fold, read from its transaction blob — the
 * same anchor the footer meter draws (findMeasuringTxnIds).
 */

import { findMeasuringTxnIds } from '../utils/transaction-anchor.js';

/**
 * How many round-trips back a reading walks looking for one that measured its
 * prompt. Each step is a blob read, and a measurement many calls old describes
 * a context that has since moved on.
 * @type {number}
 */
export const MAX_ANCHOR_LOOKBACK = 5;

/** Metadata keys the worker keeps the running totals under (worker/spend.go). */
const SPEND_METADATA_KEYS = Object.freeze({
  newInputTokens: 'spendNewInputTokens',
  outputTokens: 'spendOutputTokens',
  costNanoUSD: 'spendCostNanoUSD',
  unpricedCalls: 'spendUnpricedCalls',
});

/**
 * A round-trip's context reading, as its transaction blob states it.
 * @typedef {object} ContextReading
 * @property {number} inputTokens - Prompt tokens sent
 * @property {number|null} cachedTokens - Of those, served from cache; null when the provider did not say
 * @property {boolean} inputTokensApproximate - The count is a local fallback estimate
 */

/**
 * The context reading a transaction blob carries, or null when that round-trip
 * never measured its prompt (stopped before usage arrived, or failed).
 *
 * The blob omits `cachedTokens` when the provider reported no cache usage and
 * carries a real 0 when it reported a miss; the absent key becomes null rather
 * than a zero a reader would take for "all of this was new".
 * @param {any} blob - A parsed transaction blob
 * @returns {ContextReading|null} The reading, or null
 */
export function contextReadingFromBlob(blob) {
  const inputTokens = Number(blob?.inputTokens) || 0;
  if (inputTokens <= 0) return null;
  const reported = blob.cachedTokens;
  return {
    inputTokens,
    cachedTokens: reported === undefined || reported === null ? null : Number(reported) || 0,
    inputTokensApproximate: blob.inputTokensApproximate === true,
  };
}

/**
 * The conversation's provider-billed cost so far, or null when no provider has
 * reported one. `complete` is false when some calls reported tokens but no
 * cost, which makes `usd` a lower bound.
 * @param {{getMetadata?: (key: string) => unknown}|null|undefined} conversation
 * @returns {{usd: number, complete: boolean}|null} The cost, or null
 */
export function conversationCost(conversation) {
  if (typeof conversation?.getMetadata !== 'function') return null;
  const nanos = conversation.getMetadata(SPEND_METADATA_KEYS.costNanoUSD);
  if (typeof nanos !== 'number' || !Number.isFinite(nanos)) return null;
  const unpriced = Number(conversation.getMetadata(SPEND_METADATA_KEYS.unpricedCalls)) || 0;
  return { usd: Math.max(0, nanos) / 1e9, complete: unpriced <= 0 };
}

/**
 * What an extension is told about a conversation's spend and context.
 * @typedef {object} ConversationUsage
 * @property {number|null} costUSD - Dollars spent so far, as the provider billed it; null when no provider has reported a cost
 * @property {boolean} costComplete - False when some calls reported no cost, so `costUSD` is a lower bound
 * @property {number} newInputTokens - Input tokens sent so far, less those served from cache; every thread included
 * @property {number} outputTokens - Output tokens generated so far; every thread included
 * @property {number|null} contextTokens - Prompt size of the root thread's latest measured round-trip; null before one, and between a fold and the next call
 * @property {boolean} contextApproximate - `contextTokens` is a local estimate, not a provider report
 * @property {number|null} contextWindow - The root model's context window; null when not yet known
 */

/**
 * Read a conversation's usage: its running spend and how full its root thread's
 * context is. Reads one transaction blob, or a few when the newest round-trips
 * never measured their prompt.
 * @param {any} conversation - A conversation (as handed to tools, commands and hooks)
 * @param {(conversationId: string, txnId: string) => Promise<any>} [loadBlob] - Reads a transaction blob; the worker's by default
 * @returns {Promise<ConversationUsage>} The reading
 */
export async function getConversationUsage(conversation, loadBlob) {
  if (!conversation || typeof conversation.getMetadata !== 'function') {
    throw new TypeError('getConversationUsage needs a conversation');
  }
  const cost = conversationCost(conversation);
  const count = (/** @type {string} */ key) => Math.max(0, Number(conversation.getMetadata(key)) || 0);

  const load = loadBlob ?? (async (convId, txnId) => {
    const { default: workerManager } = await import('../services/worker-manager.js');
    return workerManager.getTransaction(convId, txnId);
  });
  /** @type {ContextReading|null} */
  let reading = null;
  const items = conversation.rootMessageThread?.items;
  for (const txnId of findMeasuringTxnIds(items, MAX_ANCHOR_LOOKBACK)) {
    reading = contextReadingFromBlob(await load(conversation.id, txnId));
    if (reading) break;
  }

  const window = Number(conversation.contextWindow) || 0;
  return {
    costUSD: cost ? cost.usd : null,
    costComplete: cost ? cost.complete : true,
    newInputTokens: count(SPEND_METADATA_KEYS.newInputTokens),
    outputTokens: count(SPEND_METADATA_KEYS.outputTokens),
    contextTokens: reading ? reading.inputTokens : null,
    contextApproximate: reading ? reading.inputTokensApproximate : false,
    contextWindow: window > 0 ? window : null,
  };
}
