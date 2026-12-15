//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Timing of the user actions that await work before the user sees anything.
 *
 * Sending a prompt and creating a conversation each await several round trips
 * before the page responds (the composer clearing, the new tab appearing). When
 * one of them stalls, the action seems to do nothing, and the server's log
 * shows nothing wrong, because the wait is in this page. An action timed here
 * that takes {@link SLOW_ACTION_MS} or longer is reported to the application
 * log (`POST /api/client/report`, source "slow-action"), with how long each
 * awaited step took, so a pause can be put down to the step that held it.
 * @module utils/slow-action
 */

import { fetchJson } from '../services/http.js';
import { apiUrl } from './api-url.js';

/**
 * The time at which a timed action is reported: well under a pause a user
 * notices, and far above what the steps take when nothing is waiting.
 */
export const SLOW_ACTION_MS = 250;

/**
 * Cap on reports sent per page load. A cause that makes every action slow says
 * all it has to say in the first few.
 */
const MAX_REPORTS = 50;

let reportsSent = 0;

/**
 * @typedef {object} ActionTimer
 * @property {function(string): void} step - Marks the end of the named step,
 *   which ran from the previous mark (or the start).
 * @property {function(string=): void} end - Ends the action, reporting it if
 *   it was slow. An optional outcome (e.g. why it stopped early) is reported
 *   with it. Only the first call has any effect.
 */

/**
 * Start timing a user action.
 * @param {string} action - What the user did, e.g. "send"
 * @param {string} [context] - What it was done to, e.g. a conversation id
 * @returns {ActionTimer} The timer to mark steps on and end
 */
export function startActionTimer(action, context = '') {
  const start = performance.now();
  let last = start;
  let ended = false;
  /** @type {string[]} */
  const steps = [];
  return {
    step(name) {
      const now = performance.now();
      steps.push(`${name}=${Math.round(now - last)}ms`);
      last = now;
    },
    end(outcome = '') {
      if (ended) return;
      ended = true;
      const total = performance.now() - start;
      if (total < SLOW_ACTION_MS || reportsSent >= MAX_REPORTS) return;
      reportsSent++;
      const parts = [`${action} took ${Math.round(total)}ms`];
      if (context) parts.push(context);
      if (steps.length > 0) parts.push(steps.join(' '));
      if (outcome) parts.push(`outcome=${outcome}`);
      // Fire-and-forget: a report must never fail the action it describes.
      void fetchJson(apiUrl('/client/report'), {
        method: 'POST',
        body: { source: 'slow-action', event: 'info', message: parts.join(' ') },
        fallback: null
      });
    }
  };
}
