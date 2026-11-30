//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * The byte-size units shown in the UI, as messages: one place for "12 KB", so
 * every size label a viewer draws translates the same way. The figure arrives
 * already formatted; only the unit and its placement are the message's.
 * @module sdk/lib/unit-messages
 */

import { t } from './i18n.js';

/** The size units, smallest first; a size's tier indexes into this. */
export const SIZE_UNITS = /** @type {const} */ (['B', 'KB', 'MB', 'GB', 'TB']);

/**
 * A byte count's 1024-step tier: 0 for bytes, 1 for KB, and so on, capped at
 * the last unit. Counted by division rather than by logarithm, so an exact
 * power of 1024 lands on its own tier; anything under 1024 bytes (fractions and
 * negatives included) and anything non-finite is tier 0.
 * @param {number} bytes - A byte count.
 * @returns {number} The tier, an index into {@link SIZE_UNITS}.
 */
export function sizeTier(bytes) {
  if (!Number.isFinite(bytes)) return 0;
  let tier = 0;
  for (let value = bytes; value >= 1024 && tier < SIZE_UNITS.length - 1; value /= 1024) tier++;
  return tier;
}

/**
 * A formatted figure with its size unit, in the UI language.
 * @param {string} figure - The number, already formatted.
 * @param {typeof SIZE_UNITS[number]} unit
 * @returns {string} E.g. "12 KB".
 */
export function sizeWithUnit(figure, unit) {
  const n = figure;
  switch (unit) {
    case 'B': return t('{n} B', { n });
    case 'KB': return t('{n} KB', { n });
    case 'MB': return t('{n} MB', { n });
    case 'GB': return t('{n} GB', { n });
    default: return t('{n} TB', { n });
  }
}
