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

import keyShortcutManager, { isMac } from '../../services/key-shortcut-manager.js';
import { resetAllShortcuts, shortcutsEditable, shortcutsKeptByApp } from '../../services/shortcut-store.js';
import { isRemoteViewer } from '../../services/prefs.js';
import { buildEscapeBehaviourRow } from '../../services/escape-behaviour.js';
import { buildEnterKeyRow } from '../../services/enter-key.js';
import { openShortcutCaptureDialog } from './shortcut-capture-dialog.js';
import { t } from '../../../sdk/lib/i18n.js';

/** @typedef {import('../../services/key-shortcut-manager.js').ShortcutDef} ShortcutDef */

/** Category the Escape-behaviour row is appended to (home of the Pause chord). */
const ESCAPE_ROW_CATEGORY = 'Conversations';

/**
 * Keyboard shortcuts tab: every command from the KeyShortcutManager, grouped by
 * category, each showing its keys on this platform. A command's keys are one
 * button, which opens the dialog that changes them
 * (shortcut-capture-dialog.js). The manager is the single source of truth and
 * the shortcut store (services/shortcut-store.js) the one way to change it, so
 * this needs no server fetch: it renders eagerly from the shell's render() and
 * redraws its rows whenever the keys change, here or in another window. The
 * manager's labels, descriptions and categories are English source text (the
 * AboutJuggler corpus reads them as they are); they are translated here.
 */
export class ShortcutsTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {HTMLElement} @private */
    this.host = host;
    /** @type {Map<string, HTMLElement>} @private - Each listed command's row. */
    this._rows = new Map();
    /** @type {string} @private - The listed commands, to tell a new listing from a redraw. */
    this._listing = '';
    /** @type {(() => void)|null} @private - Stops hearing the manager. */
    this._offChange = null;
    /** @type {{close: () => void}|null} @private - The dialog changing a command's keys. */
    this._capture = null;
    /** @type {HTMLButtonElement|null} @private */
    this._resetAllButton = null;
  }

  /** Eager render into the tab's section (called from the shell's render()). */
  render() {
    this.renderShortcutsForm();
  }

  /** Element connected: hear the keys change, to redraw. Idempotent. */
  connect() {
    if (this._offChange) return;
    this._offChange = keyShortcutManager.onChange(() => this.refresh());
    this.refresh();
  }

  /** Tab hidden: a dialog changing a key goes with it. */
  hide() {
    this._capture?.close();
  }

  /** Panel closed: a dialog changing a key goes with it. */
  close() {
    this._capture?.close();
  }

  /** Element disconnected: stop hearing the manager, and close the dialog. */
  dispose() {
    this._offChange?.();
    this._offChange = null;
    this._capture?.close();
  }

  /**
   * Render the Keyboard shortcuts tab: every command the editor lists
   * ({@link KeyShortcutManager#byCategoryForEditor}), grouped by category, each
   * showing its keys for this platform.
   *
   * Escape is the exception, and isn't a manager command at all: it's a ladder of
   * meanings (dismiss ▸ cancel an edit ▸ stop the turn ▸ clear the prompt) rather
   * than one command, and its last two rungs are already configurable. Its row is
   * built by the module that owns that behaviour and joined onto the same category
   * as the Pause chord it trades places with.
   *
   * The message box's choice of what Enter does heads the list, under a heading
   * of its own, for the same reason and to be found: it is the one key nearly
   * every user presses, and the one setting here most people come looking for.
   */
  renderShortcutsForm() {
    const container = /** @type {HTMLElement|null} */ (this.host.querySelector('#shortcuts-form'));
    if (!container) return;
    // Hold the form's height while it is rebuilt, so a scroller above it keeps
    // its place instead of being clamped to an empty form.
    const held = container.isConnected ? container.offsetHeight : 0;
    if (held) container.style.minHeight = `${held}px`;
    container.innerHTML = '';
    this._rows.clear();

    container.appendChild(this._buildScopeBar());

    const boxHeading = document.createElement('h3');
    boxHeading.className = 'settings-section-heading caps-label-lg';
    boxHeading.textContent = t('Message box');
    container.appendChild(boxHeading);
    container.appendChild(buildEnterKeyRow());

    const groups = keyShortcutManager.byCategoryForEditor(isMac());
    for (const group of groups) {
      const heading = document.createElement('h3');
      heading.className = 'settings-section-heading caps-label-lg';
      heading.textContent = t(group.category);
      container.appendChild(heading);

      for (const def of group.shortcuts) {
        const row = this._buildShortcutRow(def);
        this._rows.set(def.id, row);
        container.appendChild(row);
      }

      if (group.category === ESCAPE_ROW_CATEGORY) container.appendChild(buildEscapeBehaviourRow());
    }
    this._listing = listingOf(groups);
    this._syncResetAll();
    if (held) container.style.minHeight = '';
  }

  /**
   * The keys changed: redraw each row's keys, or the whole list when the
   * commands listed changed (an extension's pin type came or went).
   */
  refresh() {
    if (this._listing !== listingOf(keyShortcutManager.byCategoryForEditor(isMac()))) {
      this.renderShortcutsForm();
      return;
    }
    for (const [id, row] of this._rows) this._fillRow(row, id);
    this._syncResetAll();
  }

  /**
   * Open the dialog that changes a command's keys, closing any other first.
   * @param {string} id - The command.
   */
  openCapture(id) {
    this._capture?.close();
    const capture = openShortcutCaptureDialog(id);
    this._capture = capture;
    void capture.done.then(() => {
      if (this._capture === capture) this._capture = null;
    });
  }

  /**
   * The bar heading the tab: whose shortcuts these are, and Reset all.
   * @returns {HTMLElement} The bar.
   * @private
   */
  _buildScopeBar() {
    const bar = document.createElement('div');
    bar.className = 'shortcuts-scope';
    const note = document.createElement('p');
    note.className = 'settings-description shortcuts-scope-note';
    bar.appendChild(note);
    this._resetAllButton = null;
    if (!shortcutsEditable()) {
      note.textContent = t('This window shows another computer’s sessions. Its shortcuts are this computer’s: change them in a window showing this computer’s own sessions.');
      return bar;
    }
    if (shortcutsKeptByApp()) {
      note.textContent = t('These shortcuts belong to this computer: a change applies to every Juggler window on it.');
    } else if (isRemoteViewer()) {
      note.textContent = t('These shortcuts belong to this browser: a change here leaves the computer running Juggler as it is.');
    } else {
      note.textContent = t('These shortcuts belong to this computer: a change applies to every browser tab showing Juggler on it.');
    }
    const resetAll = document.createElement('button');
    resetAll.type = 'button';
    resetAll.className = 'btn btn-sm btn-secondary shortcuts-reset-all';
    resetAll.textContent = t('Reset all');
    resetAll.title = t('Give every command its original shortcut back');
    resetAll.addEventListener('click', () => { void resetAllShortcuts(); });
    bar.appendChild(resetAll);
    this._resetAllButton = resetAll;
    return bar;
  }

  /**
   * Enable Reset all only when some key on this platform is the user's.
   * @private
   */
  _syncResetAll() {
    if (!this._resetAllButton) return;
    const mine = keyShortcutManager.overrides()[isMac() ? 'mac' : 'other'];
    this._resetAllButton.disabled = Object.keys(mine).length === 0;
  }

  /**
   * Build one shortcut row: label + description on the left, the current key(s)
   * on the right as `<kbd>`s — a command with an alias (⌘N and ⌥N for a new
   * conversation) shows every key that triggers it, since the alias exists
   * precisely because the primary chord is unreachable on some surfaces.
   * @param {ShortcutDef} def - The shortcut definition.
   * @returns {HTMLElement} The row element.
   * @private
   */
  _buildShortcutRow(def) {
    const row = document.createElement('div');
    row.className = 'settings-group provider-field shortcut-row';
    row.dataset.shortcutId = def.id;

    const info = document.createElement('div');
    info.className = 'provider-info';
    const nameEl = document.createElement('div');
    nameEl.className = 'provider-name';
    nameEl.textContent = keyShortcutManager.labelText(def.id);
    const desc = document.createElement('div');
    desc.className = 'provider-description';
    desc.textContent = keyShortcutManager.descriptionText(def.id);
    info.appendChild(nameEl);
    info.appendChild(desc);
    row.appendChild(info);

    const ctrl = document.createElement('div');
    ctrl.className = 'provider-control shortcut-control';
    row.appendChild(ctrl);

    this._fillRow(row, def.id);
    return row;
  }

  /**
   * Draw a row's keys: one button that opens the dialog changing them, or plain
   * keys where they cannot be changed.
   * @param {HTMLElement} row
   * @param {string} id - Its command.
   * @private
   */
  _fillRow(row, id) {
    const ctrl = /** @type {HTMLElement} */ (row.querySelector('.shortcut-control'));
    const fixed = keyShortcutManager.all().find((d) => d.id === id)?.fixed ?? false;
    const editable = shortcutsEditable() && !fixed;
    const tag = editable ? 'BUTTON' : 'SPAN';
    // Redrawn in place, so the button keeps the keyboard focus the dialog hands
    // back to it on closing.
    let keys = /** @type {HTMLElement|null} */ (ctrl.firstElementChild);
    if (keys?.tagName !== tag) {
      keys = editable ? this._keysButton(id) : keysSpan();
      ctrl.replaceChildren(keys);
    }
    keys.replaceChildren();
    if (keyShortcutManager.isCustomised(id) && !fixed) {
      const mark = document.createElement('span');
      mark.className = 'shortcut-custom-mark';
      mark.title = t('Changed from the original shortcut');
      keys.appendChild(mark);
    }
    const combos = keyShortcutManager.formatBindings(id);
    for (const combo of combos) {
      const key = document.createElement('kbd');
      key.className = 'shortcut-keycap';
      key.textContent = combo;
      keys.appendChild(key);
    }
    if (combos.length === 0) {
      const none = document.createElement('span');
      none.className = 'shortcut-keycap shortcut-none';
      none.textContent = t('Not set');
      keys.appendChild(none);
    }
  }

  /**
   * The button a command's keys are drawn in, which opens the dialog changing them.
   * @param {string} id - Its command.
   * @returns {HTMLButtonElement} The button, empty.
   * @private
   */
  _keysButton(id) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'shortcut-keys';
    const label = t('Change the shortcut for {command}', { command: keyShortcutManager.labelText(id) });
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => this.openCapture(id));
    return button;
  }
}

/**
 * What a command's keys are drawn in where they cannot be changed.
 * @returns {HTMLSpanElement} The span, empty.
 */
function keysSpan() {
  const span = document.createElement('span');
  span.className = 'shortcut-keys';
  return span;
}

/**
 * The listed commands as one string, to tell whether the listing changed.
 * @param {Array<{category: string, shortcuts: ShortcutDef[]}>} groups
 * @returns {string} Their ids, in order.
 */
function listingOf(groups) {
  return groups.flatMap((g) => g.shortcuts.map((d) => d.id)).join('\n');
}
