//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Seeded randomness for ambient activity sounds: the same seed always gives the
 * same sequence, so a desk keeps its character and a render repeats exactly.
 * Soundscapes receive it as `host.rng` (`juggler/soundscape`'s `SoundRng`).
 * @module services/sonic/rng
 */

/**
 * FNV-1a 32-bit hash of a string.
 * @param {string} str - Text to hash.
 * @returns {number} Unsigned 32-bit hash.
 */
export function hashSeed(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * mulberry32: small, fast, and good enough for sound.
 * @param {number} seed - 32-bit seed.
 * @returns {() => number} Generator of numbers in [0, 1).
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A seeded random stream. `fork(label)` depends only on this stream's seed and
 * the label, never on how much has been drawn, so adding a draw in one place
 * never changes what a forked stream produces.
 * @param {number|string} seed - Seed; a string is hashed.
 * @returns {import('juggler/soundscape').SoundRng} The stream.
 */
export function makeRng(seed) {
  const base = typeof seed === 'string' ? hashSeed(seed) : seed >>> 0;
  const next = mulberry32(base);
  return {
    next,
    range: (lo, hi) => lo + (hi - lo) * next(),
    int: (lo, hi) => lo + Math.floor((hi - lo + 1) * next()),
    pick: (items) => /** @type {any} */ (items[Math.floor(next() * items.length)]),
    chance: (p) => next() < p,
    fork: (label) => makeRng((hashSeed(String(label)) ^ Math.imul(base, 0x9e3779b1)) >>> 0),
  };
}
