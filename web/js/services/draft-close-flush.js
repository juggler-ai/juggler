//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * @file Putting rescued composer drafts on disk before this page goes, and
 * answering the native host's close-requested announcement with the outcome.
 * The app (app.js) supplies the parts; they are parameters so a test can stand
 * in a worker that fails and a host that listens.
 */

import { reportFault } from '../utils/fault-report.js';

/**
 * @typedef {object} DraftFlushParts
 * @property {() => Iterable<string>} rescue - Rescues every pending draft into
 *   its conversation and returns the conversations it rescued.
 * @property {(conversationId: string) => Promise<unknown>} flush - Forces one
 *   conversation to disk; rejects when the save failed or went unanswered.
 * @property {() => Promise<string[]>} [edits] - Keeps a copy of every unsaved
 *   edit to a file and names the files edited and never saved.
 * @property {(token: string) => void} [alive] - Tells the host this page is
 *   still working on its answer to the announcement token names.
 * @property {(token: string, unsaved: number, edits?: string[]) => Promise<void>} report -
 *   Answers the host's announcement, naming how many conversations could not
 *   be confirmed on disk, and the files holding edits never saved.
 */

/**
 * Rescue every pending draft and force the affected conversations to disk.
 * Always settles: a flush that fails or goes unanswered costs its own bounded
 * wait and nothing more, and is reported as a viewer fault naming the
 * conversation whose rescued draft may not be on disk.
 * @param {Pick<DraftFlushParts, 'rescue' | 'flush'>} parts
 * @returns {Promise<number>} How many conversations could not be confirmed on
 *   disk: their flush failed or went unanswered.
 */
export async function flushRescuedDrafts({ rescue, flush }) {
  const rescued = [...rescue()];
  const outcomes = await Promise.allSettled(rescued.map((id) => flush(id)));
  let unsaved = 0;
  outcomes.forEach((outcome, i) => {
    if (outcome.status !== 'rejected') return;
    unsaved++;
    reportFault('draft-flush', outcome.reason, { conversationId: rescued[i] });
  });
  return unsaved;
}

/**
 * Answer the native host's warning that this window is about to close: put the
 * drafts on disk and keep a copy of every unsaved edit, then tell the host it
 * may proceed, naming the conversations that could not be confirmed saved and
 * the files edited and never saved, so it can ask before the window goes. The
 * host waits on that reply, so this always answers.
 *
 * The host waits for as long as this page says it is working, and gives up on
 * one that falls silent, so the page says so (parts.alive) the moment the
 * announcement arrives — ahead of the rescue, which a busy page can take a
 * while over — and then every beatMs until the answer goes. The beats ride
 * this page's main thread, the one the flush needs: a page held there for long
 * goes quiet, which is what the host gives up on.
 * @param {string | undefined} token - Ack token identifying the host's
 *   announcement; without one there is no host waiting.
 * @param {DraftFlushParts} parts
 * @param {number} [beatMs] - How often the host asked for a sign of life; a
 *   host that asked for none is sent none.
 * @returns {Promise<void>}
 */
export async function answerCloseRequest(token, parts, beatMs) {
  const { alive } = parts;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let beat;
  if (token && alive && beatMs && beatMs > 0) {
    alive(token);
    beat = setInterval(() => alive(token), beatMs);
  }
  try {
    const [unsaved, edits] = await Promise.all([
      flushRescuedDrafts(parts),
      parts.edits ? parts.edits().catch((err) => {
        reportFault('edit-flush', err);
        return /** @type {string[]} */ ([]);
      }) : [],
    ]);
    clearInterval(beat);
    if (token) await parts.report(token, unsaved, edits);
  } finally {
    clearInterval(beat);
  }
}
