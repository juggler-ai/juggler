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
 *
 * A report also lists the HTTP requests that finished during the action, each
 * split by its Resource Timing into the time before it was sent (queued: in
 * this page, waiting for a connection to the host) and the time the server
 * took to start answering. The two say whether a slow step waited on the
 * server or on the browser.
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
 * How many recent request timings are kept for the next report: more than one
 * action makes, and few enough to cost nothing.
 */
const MAX_KEPT_REQUESTS = 100;

/**
 * How many requests one report lists, slowest first. The server truncates a
 * report's message at 500 characters.
 */
const MAX_REPORTED_REQUESTS = 5;

/** @type {PerformanceResourceTiming[]} */
const recentRequests = [];

/** @type {PerformanceObserver|null} */
let requestObserver = null;

/**
 * Start collecting request timings, once. An observer rather than
 * performance.getEntriesByType, because the page's own buffer stops taking
 * entries once 250 have been recorded, which a long-lived window soon has.
 * @returns {void}
 */
function observeRequests() {
  const Observer = globalThis.PerformanceObserver;
  if (requestObserver || typeof Observer !== 'function') return;
  try {
    requestObserver = new Observer((list) => keepRequests(list.getEntries()));
    requestObserver.observe({ type: 'resource' });
  } catch {
    requestObserver = null;
  }
}

/**
 * Keep the fetch and XHR timings among entries, dropping the oldest past
 * MAX_KEPT_REQUESTS.
 * @param {PerformanceEntryList} entries - Resource timings
 * @returns {void}
 */
function keepRequests(entries) {
  for (const entry of entries) {
    const timing = /** @type {PerformanceResourceTiming} */ (entry);
    if (timing.initiatorType !== 'fetch' && timing.initiatorType !== 'xmlhttprequest') continue;
    recentRequests.push(timing);
  }
  if (recentRequests.length > MAX_KEPT_REQUESTS) {
    recentRequests.splice(0, recentRequests.length - MAX_KEPT_REQUESTS);
  }
}

/**
 * Describe the requests that started at or after start, slowest first: each
 * one's path, its total time, and, when the browser exposes them, how long it
 * waited before being sent and how long the server took to start answering.
 * @param {number} start - performance.now() at the start of the action
 * @returns {string} e.g. "requests: /skills 1440ms (queued 1410ms, server 25ms)"
 */
function describeRequests(start) {
  const during = recentRequests
    .filter((r) => r.startTime >= start)
    .sort((a, b) => b.duration - a.duration)
    .slice(0, MAX_REPORTED_REQUESTS);
  if (during.length === 0) return '';
  // Paths are shown relative to the API's base ("/skills"), which differs by
  // the base path the page was served under.
  let apiBase = '';
  try {
    apiBase = new URL(apiUrl('/'), globalThis.location?.href).pathname;
  } catch {
    // No base to strip.
  }
  const described = during.map((r) => {
    let path = r.name;
    try {
      path = new URL(r.name).pathname;
    } catch {
      // Not a URL: keep the name as it is.
    }
    if (apiBase && path.startsWith(apiBase)) path = `/${path.slice(apiBase.length)}`;
    const total = `${path} ${Math.round(r.duration)}ms`;
    // requestStart is 0 when the browser withholds the detail.
    if (!r.requestStart) return total;
    const queued = Math.round(r.requestStart - r.startTime);
    const server = Math.round(r.responseStart - r.requestStart);
    return `${total} (queued ${queued}ms, server ${server}ms)`;
  });
  return `requests: ${described.join(', ')}`;
}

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
  observeRequests();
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
      // A request's timing reaches the observer in a task of its own, possibly
      // after the request's promise settled, so the report is put together a
      // task later, with whatever the observer holds undelivered taken too.
      setTimeout(() => {
        if (requestObserver) keepRequests(requestObserver.takeRecords());
        const requests = describeRequests(start);
        if (requests) parts.push(requests);
        // Fire-and-forget: a report must never fail the action it describes.
        void fetchJson(apiUrl('/client/report'), {
          method: 'POST',
          body: { source: 'slow-action', event: 'info', message: parts.join(' ') },
          fallback: null
        });
      }, 0);
    }
  };
}
