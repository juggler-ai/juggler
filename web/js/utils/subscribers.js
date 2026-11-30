//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * A service's subscriber list: who to tell when its state moves, and the
 * telling.
 *
 * Each subscriber is independent of the others, so one that throws is reported
 * ({@link reportFault}) and the rest are still told; nothing reaches the code
 * that made the change, which is the service's own and has no use for a
 * view's render bug.
 *
 * A Set underneath, with its iteration rules: subscribing the same function
 * twice keeps one, a subscriber removed during a notify is not called if it has
 * not been reached yet, and one added during a notify is.
 * @module utils/subscribers
 */

import { reportFault } from './fault-report.js';

/**
 * @template {unknown[]} A
 * @typedef {object} Subscribers
 * @property {(fn: (...args: A) => void) => () => void} subscribe - Add a
 *   subscriber; returns its unsubscribe.
 * @property {(...args: A) => void} notify - Call every subscriber with these arguments.
 * @property {() => void} clear - Drop every subscriber.
 */

/**
 * A subscriber list whose faults are reported under `source`.
 * @template {unknown[]} A
 * @param {string} source - What to name a throwing subscriber in a fault report.
 * @returns {Subscribers<A>} The list.
 */
export function createSubscribers(source) {
  /** @type {Set<(...args: A) => void>} */
  const fns = new Set();
  return {
    subscribe(fn) {
      fns.add(fn);
      return () => { fns.delete(fn); };
    },
    notify(...args) {
      for (const fn of fns) {
        try {
          fn(...args);
        } catch (err) {
          reportFault(source, err);
        }
      }
    },
    clear() {
      fns.clear();
    },
  };
}
