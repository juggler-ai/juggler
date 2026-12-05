//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   https://juggler.studio
//
//   This program is free software: you can redistribute it and/or modify it under the terms of
//   the GNU Affero General Public License as published by the Free Software Foundation, either
//   version 3 of the License, or (at your option) any later version. This program is distributed
//   in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
//   warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the LICENSE file or
//   <https://www.gnu.org/licenses/agpl-3.0.html> for full terms.

/**
 * Whether a plain Enter in the message box sends the message or starts a new
 * line — the user's choice, under Settings ▸ Keyboard shortcuts ▸ Message box.
 * The two modes are the pair chat apps offer (Slack's "When writing a message,
 * press Enter to…"): Enter sends, or Enter starts a new line and ⌘/Ctrl+Enter
 * sends.
 *
 * Everything else about Enter in the box is fixed, whatever the mode:
 * - Shift+Enter never sends. It is every chat app's newline chord, so a mode
 *   that made it send would ambush exactly the user who chose a mode to avoid
 *   accidental sends.
 * - ⌘/Ctrl+Enter always sends; Alt+Enter always starts a new line.
 * - On a touch composer the return key always starts a new line (the Send
 *   button is how a touch screen sends).
 * - An Enter that belongs to an input method (committing a Japanese, Chinese or
 *   Korean composition) does nothing here.
 *
 * The decision ({@link enterKeyAction}), the key names the empty-conversation
 * hint shows ({@link enterKeyBindings}) and the settings row
 * ({@link buildEnterKeyRow}) all live here, as escape-behaviour.js keeps the
 * Escape key's, so the three cannot drift apart.
 * @module services/enter-key
 */

import { cachedMachinePref, setMachinePref, notifyPrefChanged, reconcilePref } from './prefs.js';
import { isMac, formatBindingLabel } from './key-shortcut-manager.js';
import { t } from '../../sdk/lib/i18n.js';

/**
 * The preference holding the chosen mode id. A machine preference
 * (services/prefs.js): which chord sends is a habit of the keyboard in front of
 * the user, so a remote viewer keeps its own.
 */
const PREF_KEY = 'juggler-enter-key';

/** Fired on window whenever the preference changes, so open views re-render. */
export const ENTER_KEY_EVENT = 'juggler:enter-key-changed';

/**
 * The selectable modes, persisted as the preference value, each naming the
 * chord that sends: `enter` (plain Enter sends) or `mod-enter` (only ⌘/Ctrl+Enter
 * sends; plain Enter starts a new line).
 * @typedef {'enter'|'mod-enter'} EnterKeyMode
 */

/** @type {readonly EnterKeyMode[]} */
export const ENTER_KEY_MODES = ['enter', 'mod-enter'];

/** The shipped default: the behaviour Juggler had before the preference existed. */
const DEFAULT_MODE_ID = 'enter';

/**
 * The chosen mode's id, falling back to the default for a missing, corrupt or
 * retired stored value.
 * @returns {EnterKeyMode} The active mode.
 */
export function getEnterKeyMode() {
  return normaliseMode(cachedMachinePref(PREF_KEY, DEFAULT_MODE_ID));
}

/**
 * Choose a mode and notify listeners. An unknown id is ignored rather than
 * stored.
 * @param {string} id - A mode from {@link ENTER_KEY_MODES}.
 * @returns {void}
 */
export function setEnterKeyMode(id) {
  if (!ENTER_KEY_MODES.includes(/** @type {EnterKeyMode} */ (id))) return;
  void setMachinePref(PREF_KEY, id);
  notifyPrefChanged(ENTER_KEY_EVENT);
}

/**
 * @param {unknown} id - A stored or passed-in mode id.
 * @returns {EnterKeyMode} That id if it is a known mode, else the default.
 */
function normaliseMode(id) {
  return ENTER_KEY_MODES.find((m) => m === id) ?? DEFAULT_MODE_ID;
}

/**
 * The send and newline chords a mode teaches, as bindings for the key
 * formatter: Enter / Shift+Enter, or ⌘/Ctrl+Enter / Enter.
 * @param {string} [mode] - A mode id; the stored choice when omitted.
 * @returns {{send: {key: string, shift?: boolean, mod?: boolean},
 *   newline: {key: string, shift?: boolean, mod?: boolean}}} The two chords.
 */
export function enterKeyBindings(mode = getEnterKeyMode()) {
  return normaliseMode(mode) === 'mod-enter'
    ? { send: { mod: true, key: 'Enter' }, newline: { key: 'Enter' } }
    : { send: { key: 'Enter' }, newline: { key: 'Enter', shift: true } };
}

/**
 * The send and newline chords of a mode, labelled for this platform (↵ / ⇧↵ /
 * ⌘↵ on macOS, Enter / Shift+Enter / Ctrl+Enter elsewhere).
 * @param {string} [mode] - A mode id; the stored choice when omitted.
 * @returns {{send: string, newline: string}} The two labels.
 */
export function enterKeyLabels(mode) {
  const mac = isMac();
  const { send, newline } = enterKeyBindings(mode);
  return { send: formatBindingLabel(send, mac), newline: formatBindingLabel(newline, mac) };
}

/**
 * What an Enter keydown in the message box does.
 *
 * `'newline'` means the box inserts the newline itself (the key's default
 * would do something else, or nothing); `null` means the key is left to the
 * textarea, whose own Enter inserts a newline with native undo.
 * @param {KeyboardEvent} e - The keydown.
 * @param {{touch: boolean, mode?: string}} opts - Whether the box is a touch
 *   composer, and the mode (the stored choice when omitted).
 * @returns {'send'|'newline'|null} The action.
 */
export function enterKeyAction(e, { touch, mode = getEnterKeyMode() }) {
  if (e.key !== 'Enter') return null;
  // The input method's own Enter, committing a composition. WebKit delivers it
  // after compositionend, so isComposing is already false there and only
  // keyCode 229 gives it away.
  if (e.isComposing || e.keyCode === 229) return null;
  // Alt first: with both held, the chord that sends nothing wins.
  if (e.altKey) return 'newline';
  // ⌘/Ctrl+Enter, the submit chord of every other multi-line field here. Both
  // modifiers on every platform, so the habit from either works anywhere. On a
  // touch composer only a hardware keyboard can press it, so it sends there too.
  if (e.metaKey || e.ctrlKey) return 'send';
  // The onscreen keyboard's return key: never a send, whatever the mode.
  if (touch) return e.shiftKey ? null : 'newline';
  if (e.shiftKey) return null;
  return normaliseMode(mode) === 'enter' ? 'send' : null;
}

// ---------------------------------------------------------------------------
// The settings control
// ---------------------------------------------------------------------------

/**
 * Build the "Send and new line" row for the keyboard-shortcuts settings tab: a
 * picker between the two modes, each option naming its chords for this
 * platform. Shaped like the rows around it (`provider-field` card with an info
 * column and a control column).
 * @returns {HTMLElement} The settings row.
 */
export function buildEnterKeyRow() {
  const row = document.createElement('div');
  row.className = 'settings-group provider-field shortcut-row enter-key-row';

  const info = document.createElement('div');
  info.className = 'provider-info';
  const nameEl = document.createElement('div');
  nameEl.className = 'provider-name';
  nameEl.textContent = t('Send and new line');
  const desc = document.createElement('div');
  desc.className = 'provider-description';
  const mac = isMac();
  desc.textContent = t('Which key sends your message and which starts a new line. Whichever you '
    + 'choose, {modSend} always sends and {altNewline} always starts a new line. On a touchscreen, '
    + 'return starts a new line and the Send button sends.', {
    modSend: formatBindingLabel({ mod: true, key: 'Enter' }, mac),
    altNewline: formatBindingLabel({ alt: true, key: 'Enter' }, mac),
  });
  info.appendChild(nameEl);
  info.appendChild(desc);

  const ctrl = document.createElement('div');
  ctrl.className = 'provider-control';
  const select = document.createElement('select');
  select.className = 'settings-select field-input';
  select.setAttribute('aria-label', t('Which key sends a message'));
  for (const mode of ENTER_KEY_MODES) {
    const option = document.createElement('option');
    option.value = mode;
    option.textContent = t('{send} sends, {newline} starts a new line', enterKeyLabels(mode));
    select.appendChild(option);
  }
  ctrl.appendChild(select);

  const sync = () => { select.value = getEnterKeyMode(); };
  select.addEventListener('change', () => {
    setEnterKeyMode(select.value);
    sync();
  });
  // Another window changing the pref re-syncs the row. The settings tab appends
  // the row in the task that builds it and has no teardown, so a row found out of
  // the document when the pref changes has been replaced: its listener goes.
  const onChange = () => {
    if (!row.isConnected) {
      window.removeEventListener(ENTER_KEY_EVENT, onChange);
      return;
    }
    sync();
  };
  window.addEventListener(ENTER_KEY_EVENT, onChange);
  sync();

  row.appendChild(info);
  row.appendChild(ctrl);
  return row;
}

// Ask for this machine's choice at boot. A keypress in the first few
// milliseconds gets the default, which is the shipped behaviour rather than a
// wrong one.
if (typeof document !== 'undefined') {
  void reconcilePref('machine', PREF_KEY, ENTER_KEY_EVENT);
}
