//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * One audition at a time in a window: the settings Preview or the Soundscape
 * Lab, each a scripted or hand-played room that is not your agents. Starting
 * one stops the other, so two made-up rooms are never heard over each other.
 *
 * Whichever is auditioning also holds the live mute (`live-mute.js`) while it
 * plays, so a made-up turn is never heard over the real ones; this slot only
 * decides which of them that is. The mute's own rule still stands over both:
 * a sound choice the user makes anywhere asks the holder to let go, and the
 * audition stops.
 * @module services/sonic/audition
 */

/** @typedef {'preview'|'lab'} AuditionKind */

/** @type {{ kind: AuditionKind, stop: () => void }|null} */
let current = null;

/**
 * Begin an audition, stopping the one already playing in this window.
 * @param {AuditionKind} kind - What is auditioning.
 * @param {() => void} stop - Stops it, when another takes over.
 * @returns {() => void} Says this audition has ended. Harmless once another has taken over.
 */
export function beginAudition(kind, stop) {
  const was = current;
  const mine = { kind, stop };
  current = mine;
  if (was && was.stop !== stop) was.stop();
  return () => {
    if (current === mine) current = null;
  };
}

/**
 * Stop the audition playing, if it is of this kind.
 * @param {AuditionKind} kind - What to stop.
 * @returns {void}
 */
export function endAudition(kind) {
  if (current?.kind === kind) current.stop();
}
