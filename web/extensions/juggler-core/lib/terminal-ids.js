//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

/**
 * Terminal ids and the hashes the Terminal pin's agent descriptor derives
 * them from. Pure, so the engine worker can load it.
 * @module juggler-core/lib/terminal-ids
 */

/** The longest command the agent may have typed in. */
export const MAX_TYPED_COMMAND = 8000;

/** What the server accepts as a terminal id (term.ValidID). */
const TERMINAL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @param {unknown} id - A candidate id.
 * @returns {boolean} Whether it can name a terminal.
 */
export function isTerminalId(id) {
  return typeof id === 'string' && TERMINAL_ID.test(id);
}

/**
 * A 64-bit FNV-1a hash of text, as 16 hex digits: the same text always gives
 * the same answer, synchronously, in any realm.
 * @param {string} text - What to hash.
 * @returns {string} The hash.
 */
export function stableHash(text) {
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < text.length; i++) {
    lo = (lo ^ text.charCodeAt(i)) >>> 0;
    // Multiply the 64-bit value by the FNV prime, 2^40 + 0x1b3, in 32-bit halves.
    const loMul = lo * 0x1b3;
    const hiMul = hi * 0x1b3 + (lo << 8) + Math.floor(loMul / 0x100000000);
    lo = loMul >>> 0;
    hi = hiMul >>> 0;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/**
 * A new terminal id, for a terminal the user opens.
 * @returns {string} The id.
 */
export function newTerminalId() {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `term${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
