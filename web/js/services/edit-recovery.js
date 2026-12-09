//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The server's copy of unsaved editor work (`/api/edit-recovery`), so the work
 * outlives the page holding it: a page can go without being able to ask —
 * reloaded when the server restarts, killed when the system shuts down, a board
 * torn down in another window — and the next editor of the file finds it here.
 *
 * An editor saves on every change, and this keeps one write per file in
 * flight: changes settle for a moment before they are sent, and writes and
 * removals of one file go out in the order they were asked for, so a removal
 * after a save is never overtaken by it. {@link flushEditRecovery} sends
 * whatever is still settling at once, for a close that is about to happen.
 * @module services/edit-recovery
 */

import { fetchJson } from './http.js';
import { apiUrl } from '../utils/api-url.js';

/** How long a document must stay unchanged before its copy is written. */
const SETTLE_MS = 800;

/**
 * @typedef {object} EditRecoveryRecord
 * @property {string} path - The file, as the editor names it.
 * @property {string} text - The document.
 * @property {string} saved - The text as last read or saved.
 * @property {string} hash - The hash of the bytes `saved` came from.
 * @property {string} [updatedAt] - When it was written; set by the server.
 */

/**
 * @typedef {() => {text: string, saved: string, hash: string}} EditRecoveryReader
 * Reads the work as it stands, when the copy is sent rather than when it was
 * asked for, so a document is turned into a string once per write rather than
 * once per keystroke.
 */

/** @type {Map<string, {read: EditRecoveryReader, timer: ReturnType<typeof setTimeout>}>} Copies waiting to settle, by path. */
const settling = new Map();
/** @type {Map<string, Promise<void>>} The tail of each file's queue of writes. */
const queues = new Map();

/**
 * Run `send` after every earlier write or removal of `path` has finished.
 * @param {string} path - The file.
 * @param {() => Promise<unknown>} send - The request.
 * @returns {Promise<void>} Settles when it has run; a failure is logged, never thrown.
 */
function enqueue(path, send) {
  const run = (queues.get(path) || Promise.resolve()).then(send).then(() => {}, (err) => {
    console.warn('[edit-recovery] Couldn\'t update the copy of unsaved edits:', err);
  });
  queues.set(path, run);
  void run.finally(() => { if (queues.get(path) === run) queues.delete(path); });
  return run;
}

/**
 * @param {string} path - The file.
 * @param {EditRecoveryReader} read - Its work.
 * @returns {Promise<void>} Written.
 */
function put(path, read) {
  return enqueue(path, () => fetchJson(apiUrl('/edit-recovery'), { method: 'PUT', body: { path, ...read() } }));
}

/**
 * Keep a copy of a file's unsaved work, once it has stopped changing for a
 * moment. Each call restarts the wait.
 * @param {string} path - The file.
 * @param {EditRecoveryReader} read - Reads the work as it stands.
 */
export function saveEditRecovery(path, read) {
  const waiting = settling.get(path);
  if (waiting) clearTimeout(waiting.timer);
  const timer = setTimeout(() => {
    settling.delete(path);
    void put(path, read);
  }, SETTLE_MS);
  settling.set(path, { read, timer });
}

/**
 * Forget a file's unsaved work: it was saved, or thrown away.
 * @param {string} path - The file.
 * @returns {Promise<void>} Removed, or logged as not.
 */
export function discardEditRecovery(path) {
  const waiting = settling.get(path);
  if (waiting) {
    clearTimeout(waiting.timer);
    settling.delete(path);
  }
  return enqueue(path, () => fetchJson(apiUrl(`/edit-recovery?path=${encodeURIComponent(path)}`), { method: 'DELETE' }));
}

/**
 * The unsaved work kept for a file, if any.
 * @param {string} path - The file.
 * @param {AbortSignal} [signal] - Abort.
 * @returns {Promise<EditRecoveryRecord|null>} The copy, or null when there is none or it can't be read.
 */
export async function loadEditRecovery(path, signal) {
  // A copy still settling, or on its way, is newer than the one on disk.
  const waiting = settling.get(path);
  if (waiting) return { path, ...waiting.read() };
  await queues.get(path);
  const data = await fetchJson(apiUrl(`/edit-recovery?path=${encodeURIComponent(path)}`), {
    signal, fallback: null, errorPrefix: 'edit-recovery',
  });
  const record = /** @type {any} */ (data)?.record;
  return record && typeof record.text === 'string' ? record : null;
}

/**
 * Write every copy still settling now, and wait for all writes to land: a
 * close is about to take the page.
 * @returns {Promise<void>} Every copy asked for is on disk, or logged as not.
 */
export async function flushEditRecovery() {
  for (const [path, { read, timer }] of [...settling]) {
    clearTimeout(timer);
    settling.delete(path);
    void put(path, read);
  }
  await Promise.all([...queues.values()]);
}

/**
 * The page is going and nothing awaited now will finish: send each settling
 * copy on a request the browser keeps alive after the page. Such a request is
 * capped at 64 KiB, so a larger document relies on the copy already written.
 */
export function flushEditRecoveryOnHide() {
  for (const [path, { read, timer }] of [...settling]) {
    clearTimeout(timer);
    settling.delete(path);
    const body = JSON.stringify({ path, ...read() });
    if (body.length > 60_000) continue;
    try {
      void fetch(apiUrl('/edit-recovery'), {
        method: 'PUT', body, keepalive: true, headers: { 'Content-Type': 'application/json' },
      }).catch(() => {});
    } catch {
      // Nothing more can be done for this page.
    }
  }
}
