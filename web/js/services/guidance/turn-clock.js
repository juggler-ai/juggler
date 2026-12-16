//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * When a conversation's running turn started, as guidance reads it: the help
 * guide's `turn-running-ms` fact and the footer's long-turn hint both ask
 * here, so the two agree about how long a turn has run.
 * @module services/guidance/turn-clock
 */

/**
 * @param {any} conversation
 * @returns {number|null} When the earliest run now holding a claim took it, or null when none does.
 */
export function runningSince(conversation) {
  const runs = conversation?.getMetadata?.('processingState')?.runs;
  if (!runs || typeof runs !== 'object') return null;
  let since = null;
  for (const run of Object.values(runs)) {
    const at = typeof run?.claimedAt === 'number' ? run.claimedAt : run?.startedAt;
    if (typeof at === 'number' && (since === null || at < since)) since = at;
  }
  return since;
}
