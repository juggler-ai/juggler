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

import { getMode, setMode, MODES, THEME_MODE_EVENT } from '../../utils/theme-manager.js';
import { t, markForTranslation } from '../../../sdk/lib/i18n.js';
import { guidanceShown, setGuidanceShown } from '../../services/guidance/nudge-engine.js';
import { buildToggleRow } from './notifications-tab.js';
import { appendSectionHeading } from './number-field.js';
import {
  CONTEXT_CHOICES, contextLabel, defaultDiffView, setDefaultDiffView,
  defaultDiffContext, setDefaultDiffContext,
} from '../../utils/diff-view-prefs.js';

/**
 * The three modes in menu order. Labels are English source text, translated
 * where the menu is built — a t() here would run once, at import, and never
 * follow the UI language.
 */
const THEME_OPTIONS = [
  { value: MODES.SYSTEM, label: markForTranslation('System') },
  { value: MODES.LIGHT, label: markForTranslation('Light') },
  { value: MODES.DARK, label: markForTranslation('Dark') },
];

/**
 * Replace a menu's options and select value. An option with `lang` is a
 * language named in itself: shown as it is and marked as that language. Any
 * other label is English source text, translated here.
 * @param {HTMLSelectElement} select - The menu.
 * @param {ReadonlyArray<{value: string, label: string, lang?: string}>} options - Its options.
 * @param {string} value - The selection.
 * @returns {void}
 */
export function fillSelect(select, options, value) {
  select.replaceChildren();
  for (const opt of options) {
    const option = document.createElement('option');
    option.value = opt.value;
    if (opt.lang) {
      option.textContent = opt.label;
      option.lang = opt.lang;
    } else {
      option.textContent = t(opt.label);
    }
    select.appendChild(option);
  }
  select.value = value;
}

/**
 * One settings row: a name and description beside a popup menu.
 * @param {{id: string, name: string, description: string, options: ReadonlyArray<{value: string, label: string, lang?: string}>, value: string}} spec
 *   The menu id; the row's name and description, already translated; the options (see fillSelect); and the selection.
 * @returns {{row: HTMLElement, select: HTMLSelectElement}} The row and its menu.
 */
export function buildSelectRow({ id, name, description, options, value }) {
  const row = document.createElement('div');
  row.className = 'settings-group provider-field';

  const info = document.createElement('div');
  info.className = 'provider-info';
  const nameEl = document.createElement('div');
  nameEl.className = 'provider-name';
  nameEl.textContent = name;
  const desc = document.createElement('div');
  desc.className = 'provider-description';
  desc.textContent = description;
  info.appendChild(nameEl);
  info.appendChild(desc);

  const ctrl = document.createElement('div');
  ctrl.className = 'provider-control';

  const select = document.createElement('select');
  select.className = 'settings-select field-input';
  select.id = id;
  select.setAttribute('aria-label', name);
  fillSelect(select, options, value);
  ctrl.appendChild(select);

  row.appendChild(info);
  row.appendChild(ctrl);
  return { row, select };
}

/**
 * Appearance tab: the explicit theme mode, whether tips and hints are shown
 * (services/guidance/nudge-engine.js), and how diffs are drawn
 * (utils/diff-view-prefs.js). The UI language has a tab of its own
 * (language-tab.js).
 *
 * The header button is a two-state light switch and never says the word
 * "system" — it picks the mode for you, following the OS unless you ask for the
 * theme the OS isn't showing (see toggleTheme in theme-manager.js). This is
 * where the third mode is offered by name, for choosing what the app should do
 * in future rather than what it should look like right now. Reads straight from
 * the theme-manager (no server fetch) and stays in sync with the header button
 * via THEME_MODE_EVENT.
 *
 * The sessions page's Settings has no tips switch and no diff rows: tips and
 * hints are a session's, and so are the diffs those rows draw (`tips` and
 * `diffs` false).
 */
export class AppearanceTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   * @param {{tips?: boolean, diffs?: boolean}} [options] - Whether to offer the tips switch and the diff rows.
   */
  constructor(host, { tips = true, diffs = true } = {}) {
    /** @type {HTMLElement} @private */
    this.host = host;
    /** @type {boolean} @private */
    this._tips = tips;
    /** @type {boolean} @private */
    this._diffs = diffs;
    /** @type {((e: Event) => void)|null} @private - Re-syncs the menu when the theme changes elsewhere (the header button, the OS). */
    this._onThemeMode = null;
    /** @type {(() => void)|null} @private - Detaches `_onThemeMode`; null while it is not listening. */
    this._themeModeOff = null;
  }

  /** Eager render into the tab's section (called from the shell's render()). */
  render() {
    this.renderAppearanceForm();
  }

  /** Listen for theme changes made elsewhere, once a render has drawn the menu. Idempotent. */
  connect() {
    const handler = this._onThemeMode;
    if (!handler || this._themeModeOff) return;
    document.addEventListener(THEME_MODE_EVENT, handler);
    this._themeModeOff = () => document.removeEventListener(THEME_MODE_EVENT, handler);
  }

  /**
   * Element disconnected: drop the theme listener. connect() takes it again.
   */
  dispose() {
    this._themeModeOff?.();
    this._themeModeOff = null;
  }

  /**
   * Render the Appearance tab: the theme mode menu, the tips switch and the
   * diff rows.
   * @private
   */
  renderAppearanceForm() {
    const container = this.host.querySelector('#appearance-form');
    if (!container) return;

    container.innerHTML = '';

    const themeRow = this._buildThemeRow(getMode());
    container.appendChild(themeRow.row);
    if (this._tips) container.appendChild(buildToggleRow(
      t('Show tips and hints'),
      t('Tips about features you might not have found yet, and an occasional hint '
      + 'when one would help. Off, a suggestion about the conversation you’re in '
      + '— such as compacting a long one — stays as a plain button.'),
      guidanceShown(),
      (on) => setGuidanceShown(on),
    ).row);
    if (this._diffs) this._appendDiffSettings(container);

    // Keep the menu in step with the header button, which changes the same
    // setting, and with the OS while the mode is System. The listener writes to
    // the menu this render drew, so a render replaces it.
    this.dispose();
    this._onThemeMode = () => {
      themeRow.select.value = getMode();
    };
    this.connect();
  }

  /**
   * How diffs are drawn, everywhere one is shown: the two-column layout, and how
   * much of the file to show around each change.
   *
   * These are what a NEW diff starts on. Any diff can be set on its own from the
   * controls on it, and while it is, it stops following these — so changing one
   * here moves every diff the reader has not already had an opinion about. They
   * take effect in every diff already on screen, not on the next turn.
   * @param {Element} container - The form to append to.
   * @private
   */
  _appendDiffSettings(container) {
    appendSectionHeading(container, t('Diffs'));

    const { row: splitRow } = buildToggleRow(
      t('Side-by-side diffs'),
      t('Show the old and new file in two columns instead of one combined list. ' +
      'Needs a wide enough panel — a diff with no room for two columns shows the ' +
      'combined list whatever this says.'),
      defaultDiffView() === 'split',
      (on) => setDefaultDiffView(on ? 'split' : 'inline'),
    );
    container.appendChild(splitRow);

    const context = buildSelectRow({
      id: 'diff-context-select',
      name: t('Lines of context'),
      description: t(
        'Unchanged lines shown above and below each change, so you can see what it ' +
        'sits in. More is more to read; the whole file is every line of it.'),
      options: [],
      value: '',
    });
    // The labels are already in the UI language (contextLabel), so the options
    // are built here rather than by fillSelect, which would translate them again.
    const current = defaultDiffContext();
    for (const lines of CONTEXT_CHOICES) {
      const option = document.createElement('option');
      option.value = String(lines);
      option.textContent = contextLabel(lines);
      if (lines === current) option.selected = true;
      context.select.appendChild(option);
    }
    context.select.addEventListener('change', () => setDefaultDiffContext(Number(context.select.value)));
    container.appendChild(context.row);
  }

  /**
   * Build the theme row: a labelled popup menu over the three modes.
   * @param {string} mode - The currently-selected mode (one of MODES).
   * @returns {{row: HTMLElement, select: HTMLSelectElement}} The row and its menu.
   * @private
   */
  _buildThemeRow(mode) {
    const built = buildSelectRow({
      id: 'appearance-theme-select',
      name: t('Theme'),
      description: t('Follow the system setting, or hold this app to light or dark. '
        + 'The header button flips between light and dark without coming here.'),
      options: THEME_OPTIONS,
      value: mode,
    });
    built.select.addEventListener('change', () => setMode(built.select.value));
    return built;
  }
}
