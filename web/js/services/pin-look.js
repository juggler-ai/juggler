//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * How the board draws a pin's type, and the order it lists pins in.
 *
 * The look is the manifest's — an icon class, a colour, a section — with the
 * board's fallbacks for a type that names none: a generic glyph, no colour (so
 * the neutral selection), and the main section. A type that is no longer
 * registered is drawn the same way, so a pin whose extension has gone keeps a
 * place on the board that looks like a pin.
 *
 * The order is the board's own with one change: pins in the 'files' section
 * come after the rest. Every list of pins on screen — the rail, the title-bar
 * tabs, the phone chooser — and every way of stepping through them follows this
 * order, so the selection never jumps about on screen because the stored order
 * happens to interleave documents with tools.
 * @module services/pin-look
 */

import pinboardItemRegistry from '../registries/pinboard-item-registry.js';

/** @typedef {import('./pinboard-store.js').Pin} Pin */

/** How a pin is drawn when neither it nor its type says: a generic glyph, no colour. */
const FALLBACK_LOOK = { icon: 'icon-pushpin', colour: '' };

/**
 * The look a type's manifest asks for, with the board's fallbacks.
 * @param {any} type - The item type, or null for one nothing provides.
 * @returns {{icon: string, colour: string, section: string}} Glyph class, CSS colour, section.
 */
export function pinTypeLook(type) {
  /** @type {any} */
  let manifest = null;
  try {
    manifest = type?.getManifest() || null;
  } catch {
    manifest = null;
  }
  const field = (/** @type {string} */ name) => (typeof manifest?.[name] === 'string' ? manifest[name].trim() : '');
  return {
    icon: field('icon') || FALLBACK_LOOK.icon,
    colour: field('color') || FALLBACK_LOOK.colour,
    section: field('section') === 'files' ? 'files' : '',
  };
}

/**
 * Which section of the board's lists a pin goes in.
 * @param {Pin} pin - The pin.
 * @returns {string} 'files', or '' for the main section.
 */
export function pinSection(pin) {
  return pinTypeLook(pinboardItemRegistry.getType(pin.type)).section;
}

/**
 * The pins in the order every list of them is drawn: the main section, then the
 * files, each in board order.
 * @param {Pin[]} pins - The board, in stored order.
 * @returns {Pin[]} The same pins, as they are listed.
 */
export function displayOrder(pins) {
  /** @type {Pin[]} */
  const main = [];
  /** @type {Pin[]} */
  const files = [];
  for (const pin of pins) (pinSection(pin) === 'files' ? files : main).push(pin);
  return [...main, ...files];
}

/**
 * Where on the stored board a pin must go to land at a position within its own
 * section. The server moves a pin by taking it out and putting it back at an
 * index, so the answer is an index into the board without that pin.
 * @param {Array<{id: string, section: string}>} board - Every pin, in stored order.
 * @param {string} pinId - The pin being moved.
 * @param {number} toIndex - Its new position among the others of its section,
 *   counted without it: 0 puts it first, the section's size puts it last.
 * @returns {number} The board index to move it to, or -1 when it is not on the board.
 */
export function sectionMoveIndex(board, pinId, toIndex) {
  const moving = board.find((pin) => pin.id === pinId);
  if (!moving) return -1;
  const without = board.filter((pin) => pin.id !== pinId);
  const peers = without.filter((pin) => pin.section === moving.section);
  if (!peers.length) return board.findIndex((pin) => pin.id === pinId);
  const at = Math.max(0, Math.min(peers.length, toIndex));
  if (at < peers.length) return without.indexOf(/** @type {any} */ (peers[at]));
  return without.indexOf(/** @type {any} */ (peers[peers.length - 1])) + 1;
}
