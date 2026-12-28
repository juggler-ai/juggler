//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Fetching a conversation's saved document over HTTP in resumable pieces.
 *
 * A first sync of a large conversation (tens of megabytes) over the WebSocket
 * is all or nothing: a link that drops partway discards what arrived, and the
 * next init, sent from a still-empty document, asks for the whole document
 * again. Fetched here instead — GET /api/session/conversations/{id}/state, in
 * Range pieces pinned with If-Range to one version of the file — a dropped
 * link costs only the piece in flight, and not even that: the bytes a piece
 * delivered before it broke are kept, and the next request starts at the byte
 * after them. Once the whole file is in, the loader applies it to the
 * conversation's document, and the worker's init is answered with only the
 * difference between the saved file and the live document.
 *
 * The file is replaced whenever the worker saves. A piece asked for If-Range on
 * an ETag that no longer matches comes back as the whole new file (200); the
 * bytes so far belong to the old version and cannot be spliced with it, so the
 * fetch starts again from a fresh HEAD. A conversation saving faster than its
 * file can be fetched would restart forever, so the restarts are capped and the
 * caller falls back to the WebSocket.
 *
 * Network failures are retried from the byte reached, with backoff, for as long
 * as attempts keep gaining bytes; a run of attempts that gain none ends the
 * fetch, as does an HTTP error. Every failure is an exception the caller turns
 * into the ordinary WebSocket load, so nothing here can make a load worse than
 * it was without it.
 * @module services/state-fetch
 */

import { extractErrorMessage } from '../../sdk/lib/error-utils.js';

/** Below this size a conversation loads over the WebSocket as before: one message, nothing worth resuming. */
export const STATE_FETCH_MIN_BYTES = 1024 * 1024;

/** The bytes each ranged request asks for. */
export const STATE_PIECE_BYTES = 2 * 1024 * 1024;

/** How many times the file may be replaced under one fetch before it gives up. */
export const STATE_FETCH_MAX_RESTARTS = 3;

/** Consecutive failed attempts that gained no bytes before the fetch gives up. */
export const STATE_FETCH_MAX_IDLE_FAILURES = 8;

const BACKOFF_FIRST_MS = 500;
const BACKOFF_CAP_MS = 10000;

/** A piece that delivers nothing for this long is abandoned and asked for again from where it stopped. */
const STALL_MS = 30000;

/**
 * Why a fetch ended without the document. The caller loads over the WebSocket instead.
 */
export class StateFetchError extends Error {}

/**
 * @typedef {object} StateFetchOptions
 * @property {typeof fetch} [fetchImpl] - fetch to use (tests stub it)
 * @property {Record<string, string>} [headers] - Headers every request carries (the API token)
 * @property {AbortSignal} [signal] - Ends the fetch with an AbortError
 * @property {number} [minBytes] - Smallest file worth fetching; smaller returns null
 * @property {number} [pieceBytes] - Bytes per ranged request
 * @property {number} [stallMs] - A piece silent this long is retried; 0 for never
 * @property {(ms: number) => Promise<void>} [sleep] - The backoff wait (tests skip it)
 * @property {(received: number, total: number) => void} [onProgress] - Told of each chunk landed
 */

/**
 * Fetch the file at `url` whole, in resumable Range pieces.
 * @param {string} url - The state route of one conversation
 * @param {StateFetchOptions} [opts]
 * @returns {Promise<Uint8Array|null>} The file, or null when it is smaller than `minBytes`
 * @throws {StateFetchError} When the file could not be fetched; the caller falls back
 * @throws {DOMException} An AbortError when `signal` aborts
 */
export async function fetchSavedState(url, opts = {}) {
  const {
    fetchImpl = globalThis.fetch.bind(globalThis),
    headers = {},
    signal,
    minBytes = STATE_FETCH_MIN_BYTES,
    pieceBytes = STATE_PIECE_BYTES,
    stallMs = STALL_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onProgress = () => {}
  } = opts;

  let idleFailures = 0;
  let backoff = BACKOFF_FIRST_MS;
  /**
   * A failed attempt: wait, and give up once a run of them has gained nothing.
   * @param {unknown} err - What failed
   */
  const failed = async (err) => {
    if (signal?.aborted) throw signal.reason ?? err;
    idleFailures++;
    if (idleFailures >= STATE_FETCH_MAX_IDLE_FAILURES) {
      throw new StateFetchError(`gave up after ${idleFailures} attempts that gained nothing: ${extractErrorMessage(err)}`);
    }
    await sleep(backoff);
    backoff = Math.min(backoff * 2, BACKOFF_CAP_MS);
  };
  const progressed = () => {
    idleFailures = 0;
    backoff = BACKOFF_FIRST_MS;
  };

  for (let restarts = 0; ; restarts++) {
    if (restarts > STATE_FETCH_MAX_RESTARTS) {
      throw new StateFetchError(`the file was replaced ${restarts - 1} times while it was being fetched`);
    }
    const version = await headVersion(url, fetchImpl, headers, signal, failed);
    if (version.size < minBytes) return null;
    const file = new Uint8Array(version.size);
    let received = 0;
    let replaced = false;

    while (received < version.size && !replaced) {
      // A body already in hand reads to its end whatever the signal says, so the
      // abort is checked between pieces as well as by each request.
      signal?.throwIfAborted();
      const end = Math.min(received + pieceBytes, version.size) - 1;
      const piece = withStall(signal, stallMs);
      try {
        /** @type {Response} */
        let res;
        try {
          res = await fetchImpl(url, {
            headers: { ...headers, Range: `bytes=${received}-${end}`, 'If-Range': version.etag },
            signal: piece.signal,
            cache: 'no-store'
          });
        } catch (err) {
          await failed(err);
          continue;
        }
        if (res.status === 200 || res.status === 416) {
          // A new version: what was received cannot be spliced with it.
          replaced = true;
          res.body?.cancel().catch(() => {});
          break;
        }
        if (res.status !== 206) {
          throw new StateFetchError(`the state route answered ${res.status}`);
        }
        const start = rangeStart(res.headers.get('Content-Range'));
        if (start !== received || res.headers.get('ETag') !== version.etag) {
          replaced = true;
          res.body?.cancel().catch(() => {});
          break;
        }
        try {
          for await (const chunk of chunks(res, piece.alive)) {
            if (received + chunk.length > version.size) {
              throw new StateFetchError('the state route sent more bytes than the file holds');
            }
            signal?.throwIfAborted();
            file.set(chunk, received);
            received += chunk.length;
            progressed();
            onProgress(received, version.size);
          }
        } catch (err) {
          if (err instanceof StateFetchError || signal?.aborted) throw err;
          // The bytes that landed are kept; the next request starts after them.
          await failed(err);
        }
      } finally {
        piece.dispose();
      }
    }
    if (!replaced) return file;
  }
}

/**
 * HEAD the file for its size and version, retrying network failures.
 * @param {string} url
 * @param {typeof fetch} fetchImpl
 * @param {Record<string, string>} headers
 * @param {AbortSignal|undefined} signal
 * @param {(err: unknown) => Promise<void>} failed
 * @returns {Promise<{size: number, etag: string}>} The file's size and ETag
 */
async function headVersion(url, fetchImpl, headers, signal, failed) {
  for (;;) {
    /** @type {Response} */
    let res;
    try {
      res = await fetchImpl(url, { method: 'HEAD', headers, signal, cache: 'no-store' });
    } catch (err) {
      await failed(err);
      continue;
    }
    if (!res.ok) throw new StateFetchError(`the state route answered ${res.status}`);
    const size = Number(res.headers.get('Content-Length'));
    const etag = res.headers.get('ETag');
    if (!etag || !Number.isFinite(size) || size < 0 || res.headers.get('Accept-Ranges') !== 'bytes') {
      throw new StateFetchError('the state route did not offer a resumable fetch');
    }
    return { size, etag };
  }
}

/**
 * The body of a response, chunk by chunk as it arrives.
 * @param {Response} res
 * @param {() => void} alive - Called as each chunk lands, to hold off the stall watch
 * @returns {AsyncGenerator<Uint8Array>} The chunks
 * @yields {Uint8Array} Each chunk as it lands
 */
async function* chunks(res, alive) {
  if (!res.body) {
    yield new Uint8Array(await res.arrayBuffer());
    return;
  }
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      alive();
      if (value && value.length > 0) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * A request's signal: the caller's, plus an abort when the request delivers
 * nothing for `stallMs` — a connection that hangs rather than fails, which no
 * error would otherwise end. The watch is reset by every chunk, so it bounds
 * silence, not the length of a transfer.
 * @param {AbortSignal|undefined} signal
 * @param {number} stallMs
 * @returns {{signal: AbortSignal, alive: () => void, dispose: () => void}} The request's signal and its watch
 */
function withStall(signal, stallMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  const alive = () => {
    if (!stallMs) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new StateFetchError(`nothing arrived for ${stallMs}ms`)), stallMs);
  };
  alive();
  return {
    signal: controller.signal,
    alive,
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

/**
 * @param {string|null} header - A Content-Range header, `bytes <start>-<end>/<size>`
 * @returns {number} Its start, or -1 when it has none
 */
function rangeStart(header) {
  const match = /^bytes (\d+)-\d+\/\d+$/.exec(header ?? '');
  return match ? Number(match[1]) : -1;
}

