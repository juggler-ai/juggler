//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Finding a thread's round-trips — its LLM calls — from the items they left.
 *
 * The worker stamps a round-trip's `transactionId` on every item produced
 * during it, and the transaction blob behind that id is what the footer meter,
 * the cache-bust detector and the tool-drift check read. Any of those items
 * names the same round-trip, so which one is read does not matter; what matters
 * is that every round-trip leaves one that is looked at.
 *
 * The anchors are the items a round-trip PRODUCED: its text, its reasoning and
 * its tool calls. A round-trip that only thinks and calls tools — most of them,
 * in an agentic run — writes no assistant message at all, so keying on
 * assistant messages alone skips straight past it to whichever older call last
 * wrote text, and the meter then reports that call's size for as long as the
 * run stays in tools. The user message that started a round-trip carries the
 * same id but sits on the input side, and is not an anchor.
 *
 * A round-trip whose only call was a meta tool (`drop_context_items`), answered
 * in the worker, leaves nothing but its `meta-tool-result`, so that names the
 * round-trip too. It has no transcript row, so it is never the item a panel is
 * opened on. The worker's meter reads the same anchors (worker/meter.go,
 * meterContext); the two lists change together.
 */

import { arrayItems } from '../model/item-accessor.js';

/**
 * A thread item, read through its `get` (a Y.Map, or a stand-in with one).
 * @typedef {{get?: (key: string) => unknown}|null|undefined} AnchorItem
 */

/** Item types a round-trip produces that the transcript draws; see the module comment. */
const DRAWN_OUTPUT_TYPES = new Set(['assistant', 'thinking', 'tool-action']);

/** Every item type a round-trip produces, drawn or not. */
const ROUND_TRIP_OUTPUT_TYPES = new Set([...DRAWN_OUTPUT_TYPES, 'meta-tool-result']);

/**
 * The transactionId an item anchors, or '' when it is not a round-trip's output.
 * @param {AnchorItem} item
 * @param {Set<string>} [types] - The output types that count
 * @returns {string} The round-trip's transactionId, or ''
 */
function anchoredTxnId(item, types = ROUND_TRIP_OUTPUT_TYPES) {
  const get = item?.get?.bind(item);
  const type = get?.('type');
  if (!get || typeof type !== 'string' || !types.has(type)) return '';
  return String(get('transactionId') || '');
}

/**
 * The transactionId of a thread's most recent round-trip.
 * @param {ReadonlyArray<AnchorItem>|null|undefined} items - Y.Array items (or empty)
 * @returns {string} transactionId, or '' if no round-trip has left an item
 */
export function findLastRoundTripTxnId(items) {
  return findRoundTripTxnIds(items, 1)[0] ?? '';
}

/**
 * The same anchors, newest first, stopping at `limit`.
 *
 * The most recent round-trip is not always one that can say what it sent — a
 * call stopped before its provider reported usage, or one that failed, writes a
 * blob with no input count. A consumer that needs a measurement rather than
 * simply the latest round-trip walks back from the newest until it finds one,
 * which is what the limit bounds: each step costs a blob read, and a
 * measurement many calls old describes a context that has since moved on.
 * @param {ReadonlyArray<AnchorItem>|null|undefined} items - Y.Array items (or empty)
 * @param {number} [limit] - How many to return at most
 * @returns {string[]} transactionIds, newest first; empty if the thread has none
 */
export function findRoundTripTxnIds(items, limit = 1) {
  /** @type {string[]} */
  const found = [];
  if (!items || limit <= 0) return found;
  for (let i = items.length - 1; i >= 0 && found.length < limit; i--) {
    const txnId = anchoredTxnId(items[i]);
    // One round-trip leaves several items, and they share its id.
    if (txnId && !found.includes(txnId)) found.push(txnId);
  }
  return found;
}

/**
 * Whether an item is a compaction fold (a bounded-compaction thread).
 * @param {AnchorItem} item
 * @returns {boolean} True for a fold
 */
function isFold(item) {
  return item?.get?.('type') === 'thread' && item.get('boundedCompaction') === true;
}

/**
 * The anchors whose measurement describes the thread as it stands: the same
 * walk as findRoundTripTxnIds, over the round-trips since the thread's last
 * fold only. What a context reading uses — the footer meter and
 * `getConversationUsage`.
 *
 * A fold shrinks the context, and every call before it measured the history it
 * took. The walk stops at a fold, and at a round-trip the fold left standing in
 * the recent turns it kept (its `tailTxnIds`), which sits after the fold but is
 * just as old. Empty between a fold and the next call: nothing has measured the
 * thread since. The worker's meter reads by the same rule (worker/meter.go,
 * meterContext).
 * @param {ReadonlyArray<AnchorItem>|null|undefined} items - Y.Array items (or empty)
 * @param {number} [limit] - How many to return at most
 * @returns {string[]} transactionIds, newest first; empty when none since the last fold
 */
export function findMeasuringTxnIds(items, limit = 1) {
  /** @type {string[]} */
  const found = [];
  if (!items || limit <= 0) return found;
  /** @type {Set<string>} */
  const stale = new Set();
  for (const item of items) {
    if (!isFold(item)) continue;
    for (const id of arrayItems(item?.get?.('tailTxnIds'))) {
      if (typeof id === 'string') stale.add(id);
    }
  }
  for (let i = items.length - 1; i >= 0 && found.length < limit; i--) {
    if (isFold(items[i])) break;
    const txnId = anchoredTxnId(items[i]);
    if (!txnId) continue;
    if (stale.has(txnId)) break;
    if (!found.includes(txnId)) found.push(txnId);
  }
  return found;
}

/**
 * The transactionId of a thread's first round-trip: the one that measured
 * what the request held before any conversation.
 * @param {ReadonlyArray<AnchorItem>|null|undefined} items - Y.Array items (or empty)
 * @returns {string} transactionId, or '' if no round-trip has left an item
 */
export function findFirstRoundTripTxnId(items) {
  if (!items) return '';
  for (let i = 0; i < items.length; i++) {
    const txnId = anchoredTxnId(items[i]);
    if (txnId) return txnId;
  }
  return '';
}

/**
 * The same anchor, named by item rather than by round-trip: the id of the most
 * recent item a round-trip produced — of `txnId`'s round-trip when one is given.
 * The transaction panel is a lens on a selected item, so anything wanting to
 * *open* a round-trip needs an item of it, not the blob id.
 * @param {ReadonlyArray<AnchorItem>|null|undefined} items - Y.Array items (or empty)
 * @param {string} [txnId] - The round-trip to name an item of; any when omitted
 * @returns {string} itemId, or '' if there is no such item
 */
export function findLastRoundTripItemId(items, txnId) {
  if (!items) return '';
  for (let i = items.length - 1; i >= 0; i--) {
    const anchored = anchoredTxnId(items[i], DRAWN_OUTPUT_TYPES);
    if (!anchored || (txnId && anchored !== txnId)) continue;
    const itemId = String(items[i]?.get?.('itemId') || '');
    if (itemId) return itemId;
  }
  return '';
}
