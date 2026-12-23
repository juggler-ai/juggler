//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The shared harmony every Orrery desk plays in: the kit's key (D major), a
 * slow random walk between its four consonant chords (`CHORDS`), and a
 * room-wide suspension while anyone waits. Desks draw melody only from the current chord's tones, so any
 * number of desks can play at once without clashing.
 * @module extensions/juggler-core/sounds/orrery/harmony
 */

import { CHORDS } from 'juggler/soundscape-kit';

/** @typedef {import('juggler/soundscape-kit').Chord} Chord */
/** @typedef {import('juggler/soundscape-kit').ChordId} ChordId */

/** @type {Readonly<Record<ChordId, ChordId[]>>} Where each chord may move next: a plagal, dominant-free walk that never arrives. */
const NEXT = Object.freeze({ I: ['vi', 'IV', 'ii', 'IV'], vi: ['IV', 'ii', 'I'], IV: ['I', 'ii', 'vi', 'I'], ii: ['I', 'IV', 'vi'] });

/**
 * The harmony sounding at one moment.
 * @typedef {{ id: ChordId, chord: Chord, suspended: boolean }} HarmonyAt
 */

/**
 * @typedef {object} Conductor
 * @property {(fn: (id: ChordId, at: number) => void) => void} onChord - Hear every chord change.
 * @property {(when: number) => void} begin - Start the clock at `when` (once).
 * @property {(until: number) => void} advance - Decide every chord change up to `until`.
 * @property {(on: boolean, when: number) => void} setSuspended - Hold or release the room's suspension.
 * @property {(when: number) => HarmonyAt} at - The chord and suspension sounding at `when`.
 */

/**
 * The harmonic clock. Chord changes are decided only as time reaches them (in
 * `advance`), so a suspension can hold the current chord while someone waits,
 * up to `maxSuspend` seconds (a wait nobody answers must not stop the harmony
 * for good), then release it a few seconds after the resolution.
 * @param {import('juggler/soundscape').SoundRng} rng - Seeded randomness.
 * @param {{ minHold?: number, maxHold?: number, start?: ChordId, afterResolve?: number, maxSuspend?: number }} [options] - Timing.
 * @returns {Conductor} The conductor.
 */
export function createConductor(rng, { minHold = 28, maxHold = 48, start = 'I', afterResolve = 6, maxSuspend = 60 } = {}) {
  /** @type {{ at: number, id: ChordId }[]} */
  const segments = [];
  /** @type {{ at: number, on: boolean }[]} */
  const suspensions = [{ at: -Infinity, on: false }];
  let nextChange = Infinity;
  /** @type {((id: ChordId, at: number) => void)[]} */
  const listeners = [];

  /**
   * @param {number} when
   * @returns {ChordId} The chord sounding at `when`.
   */
  const chordAt = (when) => {
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg && seg.at <= when) return seg.id;
    }
    return segments[0]?.id ?? start;
  };

  /**
   * @param {number} when
   * @returns {boolean} Whether the room is suspended at `when`.
   */
  const suspendedAt = (when) => {
    for (let i = suspensions.length - 1; i >= 0; i--) {
      const s = suspensions[i];
      if (s && s.at <= when) return s.on;
    }
    return false;
  };

  return {
    onChord(fn) {
      listeners.push(fn);
    },
    begin(when) {
      if (segments.length) return;
      segments.push({ at: when, id: start });
      nextChange = when + rng.range(minHold, maxHold);
      for (const fn of listeners) fn(start, when);
    },
    advance(until) {
      while (segments.length && nextChange <= until) {
        const since = suspensions.at(-1)?.at ?? -Infinity;
        if (suspendedAt(nextChange) && nextChange < since + maxSuspend) {
          // Hold the chord while anyone waits, for a while; setSuspended(false)
          // or the end of the hold sets the next change.
          nextChange = since + maxSuspend;
          continue;
        }
        const id = rng.pick(NEXT[segments.at(-1)?.id ?? start]);
        segments.push({ at: nextChange, id });
        for (const fn of listeners) fn(id, nextChange);
        nextChange += rng.range(minHold, maxHold);
      }
    },
    setSuspended(on, when) {
      if (suspensions.at(-1)?.on === on) return;
      suspensions.push({ at: when, on });
      if (!on) nextChange = Math.min(nextChange, when + afterResolve + rng.range(0, 4));
    },
    at(when) {
      const id = chordAt(when);
      return { id, chord: CHORDS[id], suspended: suspendedAt(when) };
    },
  };
}
