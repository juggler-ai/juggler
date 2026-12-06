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

import { buildModelConfig } from '../../model/model-config.js';
import { presentPopup } from '../../utils/popup-surface.js';
import { closePopupById } from '../../utils/popup-manager.js';
import '../model-picker/model-chip.js';
import wsService from '../../services/websocket.js';
import { t } from '../../../sdk/lib/i18n.js';
import { providerAuthHint } from '../../utils/provider-text.js';

/**
 * Popup id shared by every settings model row, on whichever tab, so opening one
 * row's picker closes another's — two pickers over one modal would be two
 * answers to one question.
 */
const MODEL_PICKER_POPUP_ID = 'settings-model-picker';

/**
 * The base of a settings tab that hosts model rows (the Models and Sub-agents
 * tabs): each row a `<model-chip>` that opens the same `<model-picker>` the
 * composer uses, and a status line describing the current (or automatic)
 * choice. It follows the published provider list, so a picker offers an
 * account added after the panel opened, and it holds a redraw back while a
 * picker is open, since redrawing a row would replace the chip the picker
 * hangs from.
 *
 * A subclass draws its rows in `_drawModelRows()` and re-reads its choices in
 * `_refreshChoices()`, which a provider push calls once the rows are drawn.
 */
export class ModelRowsTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {HTMLElement} @protected */
    this.host = host;
    /** @type {any[]} @protected */
    this.providers = [];
    /** @type {boolean} @protected - Whether the model rows have been drawn, so a push has rows to redraw. */
    this._fieldsRendered = false;
    /** @type {{picker: any, offered: () => any[]}|null} @private - The open model picker and the providers its row offers. */
    this._openPicker = null;
    /** @type {boolean} @private - A redraw was held back while a picker was open, so the rows are redrawn when it closes. */
    this._rowsStale = false;
    /** @type {(() => void)|null} @private - Drops the providers-update subscription; null while not taken. */
    this._providersUpdateOff = null;
  }

  /**
   * Follow the published provider list. The panel reads it once, when it first
   * opens, but an account added from the Providers tab, a sign-in, or a model
   * hidden in another window arrives later as a providers-update push — and a
   * picker still offering the old list shows none of the new account's models.
   * Idempotent; taken again after dispose().
   */
  connect() {
    if (this._providersUpdateOff) return;
    this._providersUpdateOff = wsService.on('providers-update', (/** @type {unknown} */ data) => {
      this._adoptProviders(data);
    });
  }

  /**
   * Element disconnected: drop the providers-update subscription and close the
   * model picker if one is open. The picker is drawn into <body>, not this tab's
   * section, so it would outlive the panel; every other listener this tab takes
   * is on a control inside its own section.
   */
  dispose() {
    this._providersUpdateOff?.();
    this._providersUpdateOff = null;
    closePopupById(MODEL_PICKER_POPUP_ID);
  }

  /**
   * Adopt a pushed provider list: hand it to an open picker at once, then re-read
   * the choices — what "Automatic" resolves to follows the list — and redraw
   * the rows with both.
   * @param {unknown} data - The pushed list.
   * @private
   */
  _adoptProviders(data) {
    if (!Array.isArray(data)) return;
    // Sorted as the panel's own load sorts it, so the picker's groups keep their order.
    this.providers = [...data].sort(
      (/** @type {any} */ a, /** @type {any} */ b) => String(a.displayName).localeCompare(String(b.displayName))
    );
    if (this._openPicker) this._openPicker.picker.providers = this._openPicker.offered();
    if (this._fieldsRendered) void this._refreshChoices();
  }

  /**
   * Re-read this tab's model choices and redraw its rows. Overridden.
   * @returns {Promise<void>}
   * @protected
   */
  async _refreshChoices() {}

  /**
   * Draw this tab's model rows. Overridden.
   * @protected
   */
  _drawModelRows() {}

  /**
   * Redraw every model row on this tab.
   * @protected
   */
  _renderModelRows() {
    this._rowsStale = false;
    this._drawModelRows();
  }

  /**
   * Redraw the rows after a re-read, unless a picker is open, in which case
   * they are redrawn when it closes.
   * @protected
   */
  _redrawUnlessPicking() {
    if (this._openPicker) {
      this._rowsStale = true;
      return;
    }
    this._renderModelRows();
  }

  /**
   * The providers a chat model can be chosen from: every one that can hold a
   * conversation. A decision-only provider is left out of the chat rows, whose
   * models are used to write text.
   * @returns {any[]} The chat providers.
   * @protected
   */
  _chatProviders() {
    return this.providers.filter((/** @type {any} */ p) => !p.decisionOnly);
  }

  /**
   * The providers a decision model can be chosen from.
   * @returns {any[]} The providers that make decisions.
   * @protected
   */
  _decisionProviders() {
    return this.providers.filter((/** @type {any} */ p) => p.decisions);
  }

  /**
   * Draw one model row into its container.
   *
   * The picker is the whole control here — model, thinking level and serving
   * speed all come back on one `change` as a complete config, so these rows
   * store exactly what a conversation stores.
   * @param {object} opts
   * @param {string} opts.containerId - CSS selector for the field container.
   * @param {string} opts.nameLabel - Field label text.
   * @param {string} [opts.description] - Optional description under the label.
   * @param {{provider?: string, model?: string, thinking?: string, serviceTier?: string, explicit?: boolean, disabled?: boolean, autoResolved?: {provider: string, model: string}}} opts.current
   * @param {string} [opts.offLabel] - Label for the picker's Off row; omitted leaves the row out.
   * @param {() => any[]} [opts.offeredProviders] - The providers the picker offers, read each time it opens so it follows the published list; defaults to every provider. The chip is always given the full list, so it can name a model the picker would not offer.
   * @param {(ref: any) => string} opts.statusText - Builds the status line.
   * @param {(config: import('../../model/model-config.js').ModelConfigShape) => void} opts.onSave - Persists the chosen config, or null for Automatic.
   * @protected
   */
  _renderModelRow({ containerId, nameLabel, description, current, offLabel, offeredProviders, statusText, onSave }) {
    const container = this.host.querySelector(containerId);
    if (!container) return;
    container.innerHTML = '';

    const row = document.createElement('div');
    row.className = 'settings-group provider-field';

    const infoColumn = document.createElement('div');
    infoColumn.className = 'provider-info';

    const name = document.createElement('div');
    name.className = 'provider-name';
    name.textContent = nameLabel;
    infoColumn.appendChild(name);

    if (description) {
      const desc = document.createElement('div');
      desc.className = 'provider-description';
      desc.textContent = description;
      infoColumn.appendChild(desc);
    }

    const controlColumn = document.createElement('div');
    controlColumn.className = 'provider-control';

    const ref = current || { explicit: false };
    // Automatic is the ABSENCE of a config, which is exactly what the picker's
    // none row and the chip's placeholder already mean.
    const config = ref.explicit && ref.provider && ref.model
      ? buildModelConfig(ref.provider, ref.model, ref.thinking, ref.serviceTier)
      : null;
    const isOff = !!ref.disabled;

    const chip = /** @type {any} */ (document.createElement('model-chip'));
    chip.update({
      providers: this.providers,
      // Off has no config either, so without its own word on the chip it would
      // be indistinguishable from Automatic without opening the picker.
      placeholder: isOff ? t('Off') : t('Automatic'),
      buttonTitle: nameLabel,
      config,
    });
    chip.addEventListener('chip-toggle', () => this._openModelPicker(chip, config, onSave, { offLabel, isOff, offeredProviders }));
    // The pill promises its mini popover, so an open picker gets out of the way
    // first. Closing leaves the chip's DOM alone, so the pill is still the
    // anchor the popover then attaches to.
    chip.addEventListener('mini-requested', () => closePopupById(MODEL_PICKER_POPUP_ID));
    // The chip's own mini popover changes the thinking level without the picker.
    chip.addEventListener('change', (/** @type {Event} */ e) => {
      onSave(/** @type {CustomEvent} */ (e).detail);
    });

    const status = document.createElement('div');
    status.className = 'key-source-hint';
    status.style.display = 'block';
    status.textContent = statusText(ref);

    controlColumn.appendChild(chip);
    controlColumn.appendChild(status);

    row.appendChild(infoColumn);
    row.appendChild(controlColumn);
    container.appendChild(row);
  }

  /**
   * Open the shared picker against one settings row.
   *
   * The settings panel is a modal, so two things matter here: the picker's own
   * Escape handling closes only the picker (popup-manager's Escape dismisses
   * every overlay, modal included), and one popup id across every row means
   * opening a second row's picker closes the first.
   * @param {any} chip - The `<model-chip>` the picker anchors to.
   * @param {import('../../model/model-config.js').ModelConfigShape} value - The config in effect.
   * @param {(config: import('../../model/model-config.js').ModelConfigShape) => void} onSave
   * @param {{offLabel?: string, isOff?: boolean, offeredProviders?: () => any[]}} [opts] - The Off row, for a row that has one, and the providers to offer.
   * @private
   */
  _openModelPicker(chip, value, onSave, { offLabel, isOff, offeredProviders } = {}) {
    // Second press on the same chip dismisses rather than re-opening.
    if (closePopupById(MODEL_PICKER_POPUP_ID)) return;

    const picker = /** @type {any} */ (document.createElement('model-picker'));
    const offered = offeredProviders || (() => this.providers);
    picker.providers = offered();
    picker.value = value;
    picker.noneLabel = t('Automatic');
    if (offLabel) picker.offLabel = offLabel;
    picker.off = !!isOff;

    /** @type {(() => void)|null} */
    let release = null;
    const close = () => {
      chip.expanded = false;
      if (release) {
        release();
        release = null;
      }
      if (this._openPicker?.picker === picker) {
        this._openPicker = null;
        if (this._rowsStale) this._renderModelRows();
      }
    };

    picker.addEventListener('change', (/** @type {Event} */ e) => {
      close();
      onSave(/** @type {CustomEvent} */ (e).detail);
    });
    picker.addEventListener('close', close);

    release = presentPopup({
      surface: picker,
      anchor: chip.button || chip,
      id: MODEL_PICKER_POPUP_ID,
      onClose: close,
      insideSelectors: ['model-chip', '.model-picker'],
    });
    this._openPicker = { picker, offered };
    chip.expanded = true;
  }

  /**
   * The request body for a model row: the whole config, or the empty pair that
   * clears the stored value back to Automatic. Both dials ride along, since a
   * stored default that dropped one would seed something the user never chose.
   * @param {import('../../model/model-config.js').ModelConfigShape} config
   * @returns {{provider: string, model: string, thinking?: string, serviceTier?: string}} The PUT body.
   * @protected
   */
  _modelRowBody(config) {
    if (!config?.provider || !config?.model) return { provider: '', model: '' };
    /** @type {{provider: string, model: string, thinking?: string, serviceTier?: string}} */
    const body = { provider: config.provider, model: config.model };
    if (config.thinking) body.thinking = config.thinking;
    if (config.serviceTier) body.serviceTier = config.serviceTier;
    return body;
  }

  /**
   * Status hint shared by every row for an explicitly pinned model: reports
   * whether its provider is registered/available and the model still listed.
   * @param {{provider?: string, model?: string}} ref
   * @returns {string} the status hint for the pinned model
   * @protected
   */
  _explicitModelStatusText(ref) {
    const p = this.providers.find((/** @type {any} */ pp) => pp.name === ref.provider);
    if (!p) return t('Provider not registered.');
    // authHint is the server's own wording for its sign-in state.
    if (!p.available) return p.authType === 'oauth_bearer'
      ? (providerAuthHint(p) || t('Provider is unavailable. Sign in to continue.'))
      : t('Provider is configured but has no API key.');
    const hasModel = p.modelsWithContext && p.modelsWithContext.some((/** @type {{id: string}} */ m) => m.id === ref.model);
    if (p.modelsWithContext && !hasModel) {
      return t('Model is not in the provider’s current model list.');
    }
    return t('Active.');
  }
}
