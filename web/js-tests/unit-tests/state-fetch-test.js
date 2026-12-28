//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The resumable fetch of a conversation's saved document (services/state-fetch.js),
 * against a stub of the state route: what a dropped piece costs, what a file
 * replaced mid-fetch costs, and when the fetch is not worth making at all.
 * The route itself is covered by cmd/juggler/server/conversation_state_route_test.go.
 * @module unit-tests/state-fetch-test
 */

import { assert } from '../utilities/test-helpers.js';
import { fetchSavedState, StateFetchError } from '../../js/services/state-fetch.js';

const { Response, Headers, ReadableStream } = globalThis;

/**
 * @param {number} size
 * @param {number} seed
 * @returns {Uint8Array} A file whose every byte says where it is
 */
function file(size, seed) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

/**
 * A body that delivers `bytes` and then, when `breakAfter` is set, fails
 * partway, as a dropped link does.
 * @param {Uint8Array} bytes
 * @param {number} [breakAfter] - Deliver only this many bytes, then error
 * @returns {ReadableStream<Uint8Array>} The body
 */
function body(bytes, breakAfter) {
  // One pull delivers the bytes, the next ends the body. The error comes on a
  // pull of its own: an error raised beside an enqueue discards what was queued.
  let delivered = false;
  return new ReadableStream({
    pull(controller) {
      if (!delivered) {
        delivered = true;
        controller.enqueue(breakAfter === undefined ? bytes : bytes.slice(0, breakAfter));
        return;
      }
      if (breakAfter === undefined) controller.close();
      else controller.error(new TypeError('the link dropped'));
    }
  });
}

/**
 * A stub of the state route serving whichever version `current()` names, as
 * the server's http.ServeContent would: HEAD, Range, If-Range.
 * @param {{bytes: Uint8Array, etag: string}} initial
 * @returns {{fetchImpl: typeof fetch, requests: Array<{method: string, range: string|null}>, serve: (v: {bytes: Uint8Array, etag: string}) => void, breakNext: (after: number) => void, throwNext: () => void}} The stub
 */
function route(initial) {
  let version = initial;
  /** @type {number|undefined} */
  let breakAfter;
  let throwNext = false;
  /** @type {Array<{method: string, range: string|null}>} */
  const requests = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (_url, init = {}) => {
    const h = new Headers(init.headers);
    const method = init.method ?? 'GET';
    requests.push({ method, range: h.get('Range') });
    if (throwNext) {
      throwNext = false;
      throw new TypeError('Load failed');
    }
    const common = { ETag: version.etag, 'Accept-Ranges': 'bytes' };
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers: { ...common, 'Content-Length': String(version.bytes.length) } });
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(h.get('Range') ?? '');
    if (!range || h.get('If-Range') !== version.etag) {
      return new Response(body(version.bytes), { status: 200, headers: common });
    }
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]), version.bytes.length - 1);
    const slice = version.bytes.slice(start, end + 1);
    const cut = breakAfter;
    breakAfter = undefined;
    return new Response(body(slice, cut), {
      status: 206,
      headers: { ...common, 'Content-Range': `bytes ${start}-${end}/${version.bytes.length}` }
    });
  };
  return {
    fetchImpl,
    requests,
    serve: (v) => { version = v; },
    breakNext: (after) => { breakAfter = after; },
    throwNext: () => { throwNext = true; }
  };
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean} Whether they hold the same bytes
 */
function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const quick = { minBytes: 1000, pieceBytes: 4000, stallMs: 0, sleep: async () => {} };

/**
 * @param {object} _ctx - Test context (unused)
 * @returns {Promise<{passed: number, failed: number, errors: string[]}>} Aggregated results
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  /**
   * @param {string} name
   * @param {() => Promise<void>} body
   */
  const check = async (name, body) => {
    try {
      await body();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // The whole point: a piece that breaks partway costs nothing it delivered.
  await check('a dropped piece resumes at the byte it reached', async () => {
    const v1 = { bytes: file(10000, 1), etag: '"v1"' };
    const r = route(v1);
    // The second ranged request breaks 1234 bytes in.
    let ranged = 0;
    const base = r.fetchImpl;
    const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
      if (init?.method !== 'HEAD' && ++ranged === 2) r.breakNext(1234);
      return base(url, init);
    });
    const got = await fetchSavedState('/state', { ...quick, fetchImpl });
    assert(got !== null && same(got, v1.bytes), 'the fetched file differs from the one served');
    const ranges = r.requests.filter((q) => q.method !== 'HEAD').map((q) => q.range);
    assert(ranges[2] === 'bytes=5234-9233',
      `after the second piece broke 1234 bytes in, the next request must start at byte 5234; requests were ${JSON.stringify(ranges)}`);
  });

  await check('a request that fails outright is asked again from the same byte', async () => {
    const v1 = { bytes: file(9000, 2), etag: '"v1"' };
    const r = route(v1);
    let ranged = 0;
    const base = r.fetchImpl;
    const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
      if (init?.method !== 'HEAD' && ++ranged === 2) r.throwNext();
      return base(url, init);
    });
    const got = await fetchSavedState('/state', { ...quick, fetchImpl });
    assert(got !== null && same(got, v1.bytes), 'the fetched file differs from the one served');
    const ranges = r.requests.filter((q) => q.method !== 'HEAD').map((q) => q.range);
    assert(ranges[1] === 'bytes=4000-7999' && ranges[2] === 'bytes=4000-7999',
      `the failed request must be repeated as it was; requests were ${JSON.stringify(ranges)}`);
  });

  // The file was saved again mid-fetch: the bytes so far are the old version,
  // and splicing them with the new one would hand the document garbage.
  await check('a file replaced mid-fetch restarts the fetch on the new version', async () => {
    const v1 = { bytes: file(10000, 3), etag: '"v1"' };
    const v2 = { bytes: file(12000, 4), etag: '"v2"' };
    const r = route(v1);
    let ranged = 0;
    const base = r.fetchImpl;
    const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
      if (init?.method !== 'HEAD' && ++ranged === 2) r.serve(v2);
      return base(url, init);
    });
    const got = await fetchSavedState('/state', { ...quick, fetchImpl });
    assert(got !== null && same(got, v2.bytes), 'the result must be the new version, whole');
    const methods = r.requests.map((q) => `${q.method} ${q.range ?? ''}`.trim());
    assert(methods.filter((m) => m === 'HEAD').length === 2 && methods.includes('GET bytes=0-3999', 3),
      `the fetch must HEAD again and start from byte 0; requests were ${JSON.stringify(methods)}`);
  });

  await check('a small file is left to the WebSocket', async () => {
    const r = route({ bytes: file(500, 5), etag: '"v1"' });
    const got = await fetchSavedState('/state', { ...quick, fetchImpl: r.fetchImpl });
    assert(got === null, 'a file under the threshold must not be fetched');
    assert(r.requests.length === 1 && r.requests[0]?.method === 'HEAD', `only the HEAD was due; got ${JSON.stringify(r.requests)}`);
  });

  await check('a file that never stops changing ends in a fallback', async () => {
    const r = route({ bytes: file(10000, 6), etag: '"v0"' });
    let n = 0;
    const base = r.fetchImpl;
    const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
      if (init?.method !== 'HEAD') r.serve({ bytes: file(10000, 7 + n), etag: `"v${++n}"` });
      return base(url, init);
    });
    let threw = null;
    try {
      await fetchSavedState('/state', { ...quick, fetchImpl });
    } catch (e) {
      threw = e;
    }
    assert(threw instanceof StateFetchError, `a fetch that can never finish must fail so the caller falls back; got ${String(threw)}`);
  });

  await check('closing the conversation ends the fetch', async () => {
    const r = route({ bytes: file(10000, 9), etag: '"v1"' });
    const controller = new AbortController();
    let ranged = 0;
    const base = r.fetchImpl;
    const fetchImpl = /** @type {typeof fetch} */ (async (url, init) => {
      if (init?.method !== 'HEAD' && ++ranged === 2) controller.abort();
      return base(url, init);
    });
    let threw = null;
    try {
      await fetchSavedState('/state', { ...quick, fetchImpl, signal: controller.signal });
    } catch (e) {
      threw = e;
    }
    assert(threw !== null && !(threw instanceof StateFetchError), `an aborted fetch must end with the abort, not a fallback; got ${String(threw)}`);
    assert(ranged <= 2, `nothing may be asked for after the abort; ${ranged} ranged requests were made`);
  });

  return { passed, failed, errors };
}
