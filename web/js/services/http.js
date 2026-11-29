//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The one JSON-over-HTTP transport for the frontend.
 *
 * Every backend call shares the same four decisions — check `ok`, dig a useful
 * message out of the error body, treat 204/empty as "no content", parse JSON —
 * and each caller that hand-rolls them ends up with a slightly different (and
 * usually weaker) policy. {@link fetchJson} makes those decisions once; the
 * caller only chooses what a failure means to it:
 *
 * - **throw** (default): no `fallback` key ⇒ failures raise an {@link HttpError}
 *   (or the transport error), message prefixed with `errorPrefix` when given.
 * - **fall back**: pass `fallback` ⇒ failures resolve to that value instead.
 *   Add `errorPrefix` to also log a warning; omit it to fail silently.
 *
 * The message a prefixed failure carries is UI text, in the UI's language:
 * `errorPrefix` is a translated message and the way it is joined to the detail
 * is one too. A failure with no prefix carries only the status and the server's
 * own words. So a caller whose error the model reads (a tool result) passes no
 * `errorPrefix` and writes its own English from the {@link HttpError}'s
 * `status` and `detail` — see services/pinboard-operations-api.js.
 *
 * A caller's `AbortError` is never a failure to absorb — it is always re-thrown,
 * even with a `fallback`, so callers that race requests can tell "superseded"
 * from "returned nothing" (see services/completions-api.js). A `timeoutMs`
 * expiry is the opposite: it is this module's own abort, not the caller's, and
 * takes the ordinary failure path so a dead link resolves to the `fallback`
 * instead of throwing something no caller asked for.
 * @module services/http
 */

import { t, serverText } from '../../sdk/lib/i18n.js';

/**
 * A message the server sent for the UI to translate: the wire form of a Go
 * msg.Message, the argument serverText() takes.
 * @typedef {{key: string, params?: Record<string, unknown>, context?: string}} ServerMessage
 */

/**
 * The message a server error body carries for the UI to translate — the
 * `message` beside `error` in the envelope every /api route writes (see
 * handlers.WriteMessageError) — or undefined when it has none.
 * @param {any} body - Parsed JSON error body
 * @returns {ServerMessage|undefined} The message, or undefined
 */
export function bodyServerMessage(body) {
  const message = body && typeof body === 'object' ? body.message : undefined;
  return message && typeof message === 'object' && typeof message.key === 'string' && message.key !== ''
    ? message : undefined;
}

/**
 * A non-OK HTTP response. Carries the status and the decoded error body so a
 * caller can branch on one specific code — e.g. skill install treating 409 as a
 * name collision — without having to read the response itself.
 */
export class HttpError extends Error {
  /**
   * @param {string} message - Human-readable message (already prefixed)
   * @param {number} status - HTTP status code
   * @param {string} detail - The server's own message, without the status prefix
   * @param {any} [body] - Parsed JSON error body, or the raw text when not JSON
   */
  constructor(message, status, detail, body) {
    super(message);
    this.name = 'HttpError';
    /** @type {number} */
    this.status = status;
    /** @type {string} */
    this.detail = detail;
    /** @type {any} */
    this.body = body;
    /**
     * The server's message for `detail`, for the UI to show translated with
     * serverText(); undefined when the server sent English alone. `detail`
     * and `message` stay English, for a caller whose text the model reads.
     * @type {ServerMessage|undefined}
     */
    this.serverMessage = bodyServerMessage(body);
  }
}

/**
 * The message to show a user for a caught request failure: an {@link HttpError}'s
 * server-supplied detail (no status prefix), any other Error's message, or
 * `fallbackMessage` when the thrown value carries nothing readable. A server
 * detail that came with a message (an HttpError's or an OpsError's
 * `serverMessage`) is shown translated.
 * @param {unknown} error - The caught value
 * @param {string} [fallbackMessage] - Used when the error says nothing useful
 * @returns {string} A message fit for an alert or status line
 */
export function httpErrorText(error, fallbackMessage = t('Request failed')) {
  if (error instanceof HttpError) return serverText(error.serverMessage, error.detail) || fallbackMessage;
  if (!(error instanceof Error) || !error.message) return fallbackMessage;
  return serverText(/** @type {any} */ (error).serverMessage, error.message);
}

/**
 * Decode a non-OK response body into a message and its parsed form. Backends
 * commonly return `{"error": "..."}` JSON; fall back to the raw text, then to
 * statusText. `detail` is empty when the response said nothing at all, so the
 * caller can avoid formatting a message that only repeats the status.
 * @param {Response} response - The non-OK response
 * @returns {Promise<{detail: string, body: any}>} Human-readable detail (possibly empty) and the decoded body
 */
async function decodeErrorBody(response) {
  let body = null;
  let detail = '';
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    if (text) {
      detail = text;
      try {
        body = JSON.parse(text);
        if (body && typeof body.error === 'string') detail = body.error;
      } catch {
        /* not JSON — the raw text is the best detail we have */
      }
    }
  } catch {
    /* body already consumed or unreadable — fall through to statusText */
  }
  return { detail: detail || response.statusText || '', body };
}

/**
 * Read the most useful error message a non-OK response offers.
 * @param {Response} response - The non-OK response
 * @returns {Promise<string>} The server's error string, the raw body, statusText, or the bare status
 */
export async function extractHttpErrorDetail(response) {
  const { detail } = await decodeErrorBody(response);
  return detail || `HTTP ${response.status}`;
}

/**
 * {@link extractHttpErrorDetail}, with the message the server sent for the UI
 * to translate it by, when it sent one.
 * @param {Response} response - The non-OK response
 * @returns {Promise<{detail: string, serverMessage: ServerMessage|undefined}>} The detail and its message
 */
export async function extractHttpErrorParts(response) {
  const { detail, body } = await decodeErrorBody(response);
  return { detail: detail || `HTTP ${response.status}`, serverMessage: bodyServerMessage(body) };
}

/**
 * Add this instance's API token to a set of request headers, for a caller that
 * builds its own `fetch` rather than going through {@link fetchJson}. Every realm
 * that talks to /api also installs a fetch shim that adds it (index.html,
 * engine-worker-runtime.js, engine-host-node.mjs); naming it here as well keeps
 * the request authorised in a realm that one day lacks the shim. No token (test
 * mode, where the gate is off) leaves the headers as they are.
 * @param {Record<string, string>} headers - Headers to extend; mutated and returned
 * @returns {Record<string, string>} The same object
 */
export function withApiToken(headers) {
  const token = /** @type {{__jugglerToken?: string}} */ (globalThis).__jugglerToken;
  if (token) headers['X-Juggler-Token'] = token;
  return headers;
}

/**
 * A request's deadline, delivered as an abort, chained to the caller's signal.
 *
 * The deadline must be told apart from the caller's own cancellation: an
 * expiry is an ordinary failure, while the caller's abort is an AbortError that
 * must reach it unchanged. So `expired()` says which it was. The caller's
 * signal still cancels the request through `signal`, and `dispose()` — called
 * in a `finally` — clears the timer and unchains it again: a turn hands one
 * long-lived signal to every request it makes, and a listener left on it would
 * hold this request's controller for the turn. With no `ms`, `signal` is the
 * caller's own and nothing is chained.
 * @param {AbortSignal|undefined} signal - The caller's signal, if any
 * @param {number|undefined} ms - The deadline; 0 or absent for none
 * @returns {{signal: AbortSignal|undefined, expired: () => boolean, dispose: () => void}} The request's signal, whether the deadline fired, and its teardown
 */
export function withDeadline(signal, ms) {
  if (!ms) return { signal, expired: () => false, dispose: () => {} };
  const deadline = new AbortController();
  let expired = false;
  const timer = setTimeout(() => { expired = true; deadline.abort(); }, ms);
  const onCallerAbort = () => deadline.abort();
  if (signal) {
    if (signal.aborted) deadline.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  return {
    signal: deadline.signal,
    expired: () => expired,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * Fetch a URL and return its JSON body under one shared failure policy.
 *
 * `body` is JSON-encoded (with the matching Content-Type) unless it is already
 * a string, Blob/File, or typed array, which is sent as-is. A 204, an empty body,
 * or a non-JSON body all resolve to `null` — a call whose response carries
 * nothing still counts as success.
 * @template T
 * @param {string} url - Absolute path or full URL
 * @param {object} [options] - Request and failure-policy options
 * @param {string} [options.method] - HTTP method (default GET)
 * @param {any} [options.body] - Request body; plain objects are JSON-encoded
 * @param {Record<string, string>} [options.headers] - Extra request headers
 * @param {AbortSignal} [options.signal] - Abort signal; an abort always re-throws
 * @param {number} [options.timeoutMs] - Give up after this long; treated as a failure, not an abort
 * @param {string} [options.errorPrefix] - Translated prefix for the error message / warning
 * @param {T} [options.fallback] - Value to resolve with instead of throwing
 * @returns {Promise<any>} Parsed JSON, `null` for an empty body, or `fallback`
 * @throws {HttpError} On a non-OK response when no `fallback` was given
 */
export async function fetchJson(url, options = {}) {
  const { method, body, headers, signal, timeoutMs, errorPrefix, fallback } = options;
  const usesFallback = Object.prototype.hasOwnProperty.call(options, 'fallback');

  // The catch below tells our expiry (ordinary failure — warn and fall back)
  // from the caller's cancellation (always re-thrown).
  const deadline = withDeadline(signal, timeoutMs);
  const effectiveSignal = deadline.signal;

  try {
    const isRawBody = body === undefined || typeof body === 'string'
      || (typeof Blob !== 'undefined' && body instanceof Blob)
      || ArrayBuffer.isView(body);
    /** @type {RequestInit} */
    const init = {
      ...(method ? { method } : {}),
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      headers: {
        ...(body !== undefined && !isRawBody ? { 'Content-Type': 'application/json' } : {}),
        ...(headers || {}),
      },
    };
    if (body !== undefined) init.body = isRawBody ? body : JSON.stringify(body);

    const response = await fetch(url, init);
    if (!response.ok) {
      const { detail, body: errorBody } = await decodeErrorBody(response);
      const status = `HTTP ${response.status}`;
      let message;
      if (errorPrefix) {
        message = detail
          ? t('{prefix}: {detail}', { prefix: errorPrefix, detail: serverText(bodyServerMessage(errorBody), detail) })
          : t('{prefix} (HTTP {status})', { prefix: errorPrefix, status: response.status });
      } else {
        message = detail ? `${status}: ${detail}` : status;
      }
      throw new HttpError(message, response.status, detail, errorBody);
    }
    if (response.status === 204 || typeof response.json !== 'function') return null;
    try {
      return await response.json();
    } catch {
      return null; // empty or non-JSON body — nothing to hand back
    }
  } catch (error) {
    // Our own expiry: report it as a plain timeout rather than an abort, so it
    // reads as the request failing (which it did) and honours the fallback.
    if (deadline.expired()) {
      const timeout = new Error(errorPrefix
        ? t('{prefix}: timed out after {ms}ms', { prefix: errorPrefix, ms: timeoutMs })
        : t('Request timed out after {ms}ms', { ms: timeoutMs }));
      if (!usesFallback) throw timeout;
      if (errorPrefix) console.warn(`${errorPrefix}:`, timeout.message);
      return fallback;
    }
    // A superseded request is not a failure the fallback should mask: callers
    // race completions and need to distinguish it from an empty result.
    if (/** @type {any} */ (error)?.name === 'AbortError') throw error;
    if (!usesFallback) throw error;
    if (errorPrefix) {
      console.warn(`${errorPrefix}:`, error instanceof Error ? error.message : error);
    }
    return fallback;
  } finally {
    deadline.dispose();
  }
}
