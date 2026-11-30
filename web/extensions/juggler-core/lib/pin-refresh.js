//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * When a pin that shows something read from the server reads it again.
 *
 * Change events arrive in bursts — an editor's save is several, a turn that
 * remembers three things is three — and each read is a round trip, so a burst
 * settles into one read. The settling has a ceiling: a timer every event
 * restarts has no floor, and while events keep arriving closer together than
 * the settling period the read would wait for ever, showing the old state
 * indefinitely rather than late.
 * @module lib/pin-refresh
 */

import { debounce } from 'juggler/utils/debounce';

/** How long a burst of change events is let settle before reading again. */
export const REFRESH_DEBOUNCE_MS = 150;

/**
 * The longest a burst may hold the read off. Generous, because coalescing is
 * worth having and a second of staleness is not worth a round trip per event —
 * but finite, which is the whole point.
 */
export const REFRESH_MAX_WAIT_MS = 1000;

/**
 * @typedef {object} PinRefresh
 * @property {() => void} schedule - Read again once the current burst settles, within the ceiling
 * @property {() => Promise<void>} now - Read again at once; settles when that read has finished
 * @property {() => void} cancel - Drop a read still settling (one already begun runs on)
 * @property {(token: number) => boolean} isCurrent - Whether the read holding `token` is still the newest
 */

/**
 * Coalesce a pin's re-reads, and number them so only the newest may draw.
 *
 * Every read is handed a token. A read started after it supersedes it, and
 * `isCurrent(token)` is how the read finds out, after each await, that its
 * answer is to be dropped rather than drawn over a newer one.
 *
 * A pin whose `read` ignores the token and serialises itself instead (one read
 * out at a time, one more owed) uses only `schedule`, `now` and `cancel`.
 * @param {(token: number) => Promise<void>} read - Read and draw, checking `isCurrent(token)` before drawing.
 * @returns {PinRefresh} The pin's refresh.
 */
export function createPinRefresh(read) {
  let generation = 0;
  const now = () => read(++generation);
  const settle = debounce(() => { void now(); }, REFRESH_DEBOUNCE_MS, { maxWait: REFRESH_MAX_WAIT_MS });
  return {
    schedule: () => settle(),
    now,
    cancel: () => settle.cancel(),
    isCurrent: (token) => token === generation,
  };
}
