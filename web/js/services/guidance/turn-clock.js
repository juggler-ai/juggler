//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * When a conversation's running turn started, as guidance reads it: the help
 * guide's `turn-running-ms` fact and the footer's long-turn hint both ask
 * here, so the two agree about how long a turn has run.
 *
 * It reads each run's `startedAt`, the anchor the spinner's elapsed time counts
 * from: the worker keeps it for the whole turn and leaves the time spent waiting
 * for an approval out of it. A run's `claimedAt` is no clock: the worker stamps
 * it again on every status write.
 * @module services/guidance/turn-clock
 */

/**
 * @param {any} conversation
 * @returns {number|null} When the earliest running turn's elapsed time began,
 *   or null when no run is timing one (none running, or parked on an approval).
 */
export function runningSince(conversation) {
  const runs = conversation?.getMetadata?.('processingState')?.runs;
  if (!runs || typeof runs !== 'object') return null;
  let since = null;
  for (const run of Object.values(runs)) {
    const at = run?.startedAt;
    if (typeof at === 'number' && (since === null || at < since)) since = at;
  }
  return since;
}
