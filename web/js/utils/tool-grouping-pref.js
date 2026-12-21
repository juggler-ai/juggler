//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * tool-grouping-pref — how much of a transcript's working detail is drawn.
 *
 * Three modes (utils/item-grouping.js does the folding):
 *   - `detailed` — every row as itself.
 *   - `grouped`  — a run of adjacent tool-use rows is drawn as ONE group tile;
 *     selecting it opens the run's rows in the next column.
 *   - `quiet`    — everything a turn did is drawn as ONE turn tile, leaving the
 *     user's message, the answer, and whatever still needs the user.
 * This is purely a display choice — nothing about it is written to the
 * conversation document.
 *
 * It belongs to the client that chose it, like the zoom and theme buttons it
 * sits beside in the header: the `window` realm (services/prefs.js), so a
 * desktop window keeps its own choice in the project's session under its window
 * role, and a remote browser keeps its own on its device without writing back.
 * Changing it in one window never redraws another window, another project, or
 * the desktop a phone dialled into. The stored value is the mode's name; a
 * `true` stored when the choice was an on/off grouping toggle reads as
 * `grouped`, and anything else unknown as `detailed`.
 *
 * A strategy can override it for its own conversations
 * (`MANIFEST.ui.toolGrouping`, utils/strategy-chrome.js): a mode's name, or
 * `'always'` (grouped) / `'never'` (detailed). The mode is then that, whatever
 * the preference says, and the preference is left as it was for every other
 * conversation.
 * @module utils/tool-grouping-pref
 */

import { cachedWindowPref, setWindowPref, notifyPrefChanged, reconcilePref } from '../services/prefs.js';
import { strategyToolGrouping } from './strategy-chrome.js';

/**
 * @typedef {'detailed'|'grouped'|'quiet'} TranscriptMode
 */

const PREF_KEY = 'juggler-tool-grouping';

/**
 * Every mode, in the order the header menu offers them (and the shortcut cycles).
 * @type {readonly TranscriptMode[]}
 */
export const TRANSCRIPT_MODES = Object.freeze(/** @type {TranscriptMode[]} */ (['detailed', 'grouped', 'quiet']));

/** Fired on window whenever the preference changes, so open views re-render. */
export const TOOL_GROUPING_EVENT = 'juggler:tool-grouping-changed';

/**
 * A stored or declared value as a mode: a mode's own name, the legacy on/off
 * toggle's `true`, or a strategy's `'always'`/`'never'`.
 * @param {unknown} value - The raw value.
 * @returns {TranscriptMode|null} The mode, or null for anything unrecognised.
 */
function asMode(value) {
  if (value === true || value === 'always') return 'grouped';
  if (value === 'never') return 'detailed';
  return TRANSCRIPT_MODES.includes(/** @type {TranscriptMode} */ (value)) ? /** @type {TranscriptMode} */ (value) : null;
}

/**
 * This window's chosen mode. Defaults to `detailed`: the flat transcript is
 * what a new user should see first.
 * @returns {TranscriptMode} The preference.
 */
export function transcriptModePref() {
  return asMode(cachedWindowPref(PREF_KEY, null)) ?? 'detailed';
}

/**
 * Fired on window when the conversation in view may have started or stopped
 * overriding the mode — it changed, or its strategy did — so the header
 * control can show it.
 */
export const TOOL_GROUPING_SCOPE_EVENT = 'juggler:tool-grouping-scope-changed';

/**
 * Say that the conversation in view may have changed whether it overrides
 * the mode. Cheap: the header re-reads and writes only what differs.
 */
export function notifyToolGroupingScope() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(TOOL_GROUPING_SCOPE_EVENT));
}

/**
 * The mode a conversation's strategy imposes (`MANIFEST.ui.toolGrouping`, read
 * off the root thread, whose strategy the whole transcript is shown under).
 * @param {{rootMessageThread?: import('../model/message-thread.js').default}|null|undefined} conversation - The conversation
 * @returns {TranscriptMode|null} The strategy's mode, or null when the preference applies
 */
export function toolGroupingOverride(conversation) {
  return asMode(strategyToolGrouping(conversation?.rootMessageThread));
}

/**
 * The mode a conversation is drawn in: as its strategy says, else as this
 * window's preference says. Every reader that draws a transcript asks this
 * rather than {@link transcriptModePref}, which is only the preference.
 * @param {{rootMessageThread?: import('../model/message-thread.js').default}|null|undefined} conversation - The conversation
 * @returns {TranscriptMode} The mode that applies to it
 */
export function transcriptModeFor(conversation) {
  return toolGroupingOverride(conversation) ?? transcriptModePref();
}

/**
 * Set the preference and notify listeners.
 * The local cache changes at once; the realm write is debounced, so the server
 * holds the previous value until the returned promise resolves.
 * @param {TranscriptMode} mode - The mode to draw transcripts in.
 * @returns {Promise<void>} Resolves when the write has been sent.
 */
export function setTranscriptMode(mode) {
  const written = setWindowPref(PREF_KEY, asMode(mode) ?? 'detailed');
  notifyPrefChanged(TOOL_GROUPING_EVENT);
  return written;
}

/**
 * Move the preference to the next mode, wrapping round (the shortcut's route).
 * @returns {TranscriptMode} The new mode.
 */
export function cycleTranscriptMode() {
  const next = TRANSCRIPT_MODES[(TRANSCRIPT_MODES.indexOf(transcriptModePref()) + 1) % TRANSCRIPT_MODES.length] ?? 'detailed';
  void setTranscriptMode(next);
  return next;
}

// Ask for this window's choice at boot; a transcript already drawn re-renders on
// the event when the answer differs from what was cached.
if (typeof document !== 'undefined') {
  void reconcilePref('window', PREF_KEY, TOOL_GROUPING_EVENT);
}
