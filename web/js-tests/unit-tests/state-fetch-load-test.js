//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * A large conversation opened by a viewer that holds none of it is fetched
 * from the state route over HTTP, in resumable pieces, before its worker's init
 * — and ends up holding the same document the worker does. Against the real
 * server: the route, the loader and the worker's answer to the init's vector.
 * The fetch's resuming and restarting are unit:state-fetch's.
 * @module unit-tests/state-fetch-load-test
 */

import {
  initializeRegistries,
  createTestSession,
  createTestConversation,
  assert
} from '../utilities/test-helpers.js';
import workerManager from '../../js/services/worker-manager.js';

/** Over the loader's 1 MiB threshold once saved. */
const BULK = 'a long tool result, saved and loaded again. '.repeat(40000);

/**
 * Where two JSON values differ, as one line per path, values cut short.
 * @param {any} a
 * @param {any} b
 * @param {string} [at]
 * @returns {string[]} The differences
 */
function differences(a, b, at = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isObj = (/** @type {any} */ v) => v !== null && typeof v === 'object';
  if (!isObj(a) || !isObj(b)) {
    const cut = (/** @type {any} */ v) => (JSON.stringify(v) ?? 'undefined').slice(0, 120);
    return [`${at || '/'}: ${cut(a)} -> ${cut(b)}`];
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].flatMap((k) => differences(a[k], b[k], `${at}/${k}`));
}

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Test results
 */
export async function runTests(_ctx) {
  await initializeRegistries();
  const session = await createTestSession();
  const conversation = await createTestConversation(session);
  const id = conversation.id;
  const loader = /** @type {any} */ (workerManager.loader);
  const realFetch = globalThis.fetch;
  const realFetchSavedState = loader._fetchSavedState;
  /** @type {Array<{method: string, range: string|null}>} */
  const stateRequests = [];
  globalThis.fetch = /** @type {typeof fetch} */ (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(`/conversations/${id}/state`)) {
      stateRequests.push({ method: init?.method ?? 'GET', range: new globalThis.Headers(init?.headers).get('Range') });
    }
    return realFetch(input, init);
  });

  /**
   * Drop the conversation from this client and load it again as a page load
   * does, returning the document it ends up with.
   * @param {any} current - The conversation as this client holds it now
   * @returns {Promise<{conversation: any, json: any}>} The reloaded conversation and its document
   */
  const reload = async (current) => {
    await workerManager.loader.destroy(current);
    session.registry.forget(id, 'test');
    await session.persistence.load();
    await session.ensureConversationLoaded(id);
    const reloaded = /** @type {any} */ (session.conversations.get(id));
    assert(!!reloaded && reloaded.loadState === 'loaded', `the conversation did not load; loadState=${reloaded?.loadState}`);
    reloaded._doc.flushPendingUpdates();
    return { conversation: reloaded, json: reloaded._doc.toJSON() };
  };

  try {
    /** @type {any} */ (conversation)._doc.setMetadata('stateFetchBulk', BULK);
    await workerManager.flushPersistence(id);

    // The baseline is today's path: the same reload with the HTTP fetch left
    // out, so the whole document comes over the WebSocket. Measured against
    // the client's own copy before the reload instead, the worker's later
    // writes (the undo-state sequence its metadata write moved) read as a
    // difference the load did not make.
    loader._fetchSavedState = async () => {};
    const overSocket = await reload(conversation);
    loader._fetchSavedState = realFetchSavedState;
    assert(stateRequests.length === 0, `the baseline reload must not use the state route; got ${JSON.stringify(stateRequests)}`);
    assert(overSocket.json.metadata?.stateFetchBulk === BULK, 'the baseline reload did not bring the saved document');

    const overHTTP = await reload(overSocket.conversation);
    assert(stateRequests.some((r) => r.method === 'HEAD') && stateRequests.some((r) => r.range?.startsWith('bytes=0-')),
      `a conversation over 1 MiB must be fetched from the state route in ranged pieces; state requests were ${JSON.stringify(stateRequests)}`);
    const diff = differences(overSocket.json, overHTTP.json);
    assert(diff.length === 0, `the document loaded through the state route differs from the one loaded over the WebSocket: ${diff.join('; ')}`);
    return { passed: 1, failed: 0, errors: [] };
  } catch (e) {
    return { passed: 0, failed: 1, errors: [`a large conversation loads through the state route: ${e instanceof Error ? e.message : String(e)}`] };
  } finally {
    globalThis.fetch = realFetch;
    loader._fetchSavedState = realFetchSavedState;
  }
}
