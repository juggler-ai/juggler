//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Lengths in code points — the unit the server's name caps count (Go runes) —
 * rather than the UTF-16 units `String.length` and an input's `maxlength`
 * count, which see an emoji as two.
 * @module utils/code-points
 */

/**
 * @param {string} s
 * @returns {number} The number of code points in s.
 */
export function codePointLength(s) {
  return [...s].length;
}

/**
 * The first `n` code points of s, never splitting a surrogate pair.
 * @param {string} s
 * @param {number} n
 * @returns {string} The prefix.
 */
export function sliceCodePoints(s, n) {
  if (n <= 0) return '';
  let units = 0;
  let count = 0;
  for (const ch of s) {
    if (count === n) break;
    units += ch.length;
    count++;
  }
  return s.slice(0, units);
}
