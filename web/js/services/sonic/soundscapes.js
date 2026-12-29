//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The soundscapes there are to play, and which of them a stored choice means.
 *
 * A soundscape is named by `<extension id>/<soundscape id>` ({@link soundscapeKey}), so two
 * extensions may ship soundscapes with the same id. A stored soundscape that is no longer
 * installed or enabled falls back to Orrery ({@link resolveSoundscape}).
 * @module services/sonic/soundscapes
 */

/** The soundscape that plays when none is chosen, or the chosen one is gone. */
export const DEFAULT_SOUNDSCAPE = '@juggler/core/orrery';

/**
 * @typedef {object} SoundscapeChoice
 * @property {string} key - `<extension id>/<soundscape id>`.
 * @property {string} name - The soundscape's display name (English source).
 * @property {typeof import('juggler/soundscape').default} SoundscapeClass - The soundscape's class.
 * @property {string|null} [extensionId] - The extension that ships it, whose catalogue translates its labels.
 * @property {string} [modulePath] - The served URL its class was loaded from.
 */

/**
 * The key a soundscape is stored under.
 * @param {string|null} extensionId - The extension that ships it, or null.
 * @param {string} soundscapeId - The soundscape's MANIFEST id.
 * @returns {string} `<extension id>/<soundscape id>`, or the bare id with no extension.
 */
export function soundscapeKey(extensionId, soundscapeId) {
  return extensionId ? `${extensionId}/${soundscapeId}` : soundscapeId;
}

/**
 * Which soundscape plays: the stored one when it is available, else Orrery, else the
 * first available, else none. Pure, so the fallback is unit-testable.
 * @param {unknown} stored - The stored key (anything, from an older build or a hand edit).
 * @param {SoundscapeChoice[]} available - The soundscapes that can play.
 * @returns {SoundscapeChoice|null} The soundscape to play.
 */
export function resolveSoundscape(stored, available) {
  return available.find((s) => s.key === stored)
    ?? available.find((s) => s.key === DEFAULT_SOUNDSCAPE)
    ?? available[0]
    ?? null;
}

/**
 * Whether a soundscape choice is the one already playing: the same key and the
 * same class, since an extension reload brings a new class under the same key.
 * @param {{ key: string, SoundscapeClass: unknown }|null} choice - The soundscape wanted.
 * @param {{ key: string, SoundscapeClass: unknown }} playing - The one playing.
 * @returns {boolean} Whether nothing need change.
 */
export function sameSoundscape(choice, playing) {
  return choice?.key === playing.key && choice.SoundscapeClass === playing.SoundscapeClass;
}

/** @type {() => SoundscapeChoice[]} */
let soundscapeSource = () => [];

/**
 * Say where the enabled soundscapes come from. The app wires the soundscape
 * registry in here rather than this module importing it, because Settings also
 * opens on the sessions page, which has no import map for the registry's
 * `juggler/*` imports; there no soundscape is offered.
 * @param {() => SoundscapeChoice[]} source - Lists the soundscapes that can play.
 * @returns {() => SoundscapeChoice[]} The source it replaces, for a test to put back.
 */
export function provideSoundscapes(source) {
  const was = soundscapeSource;
  soundscapeSource = source;
  return was;
}

/**
 * The enabled soundscapes.
 * @returns {SoundscapeChoice[]} Every soundscape that can play.
 */
export function availableSoundscapes() {
  return soundscapeSource();
}

/** @type {Set<() => void>} */
const changeListeners = new Set();

/**
 * Hear that the soundscapes may have changed: an extension enabled, disabled or
 * reloaded. Settings redraws its soundscape menu on it.
 * @param {() => void} fn - Called on each change.
 * @returns {() => void} Stops listening.
 */
export function onSoundscapesChanged(fn) {
  changeListeners.add(fn);
  return () => { changeListeners.delete(fn); };
}

/**
 * Say the soundscapes may have changed. The app calls it when the registries
 * reload; this module does not listen for that itself, for the reason
 * {@link provideSoundscapes} gives.
 * @returns {void}
 */
export function soundscapesChanged() {
  for (const fn of [...changeListeners]) fn();
}
