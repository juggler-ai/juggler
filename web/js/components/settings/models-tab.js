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

import { modelLabelFromList } from '../../model/model-display.js';
import { errorText } from '../../../sdk/lib/error-utils.js';
import { MODEL_PICKER_OFF } from '../model-picker/model-picker.js';
import defaultModelCache from '../../services/default-model-cache.js';
import * as settingsApi from '../../services/settings-api.js';
import { showAlert } from '../modal-dialog.js';
import { t } from '../../../sdk/lib/i18n.js';
import { ModelRowsTab } from './model-rows-tab.js';

/**
 * "Models" tab (id `models`): the model new conversations start on, the cheap
 * model background jobs and extensions use, the decision model, and the model
 * the composer's Enrich button rewrites prompts with. Seeded from the shared
 * loadConfig() fetch; each picker persists immediately via PUT
 * /api/default-model, /api/cheap-model, /api/decision-model or
 * /api/enrich-model.
 *
 * The models agents may ask for when they delegate are on the Sub-agents tab
 * (subagents-tab.js); the jobs the cheap model runs are switched on the
 * Conversations tab (conversations-tab.js).
 */
export class ModelsTab extends ModelRowsTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    super(host);
    /** @type {{provider: string, model: string, thinking?: string, serviceTier?: string, explicit?: boolean}} @private - Model new conversations are seeded with; explicit=false means automatic. thinking empty ⇒ the model's default level, serviceTier empty ⇒ standard serving. */
    this.defaultModel = { provider: '', model: '', explicit: false };
    /** @type {{provider?: string, model?: string, thinking?: string, serviceTier?: string, explicit?: boolean, disabled?: boolean, autoResolved?: {provider: string, model: string}}} @private - Cheap model for out-of-band micro-tasks. explicit=false means Auto; disabled=true means the user wants none, which Auto cannot express. */
    this.cheapModel = { explicit: false };
    /** @type {{provider?: string, model?: string, explicit?: boolean, available?: boolean}} @private - Decision model for tasks that want one, such as Auto-approve. explicit=false means none is chosen and the cheap model is used instead; available=false on an explicit choice means it cannot serve right now. */
    this.decisionModel = { explicit: false };
    /** @type {{provider?: string, model?: string, thinking?: string, explicit?: boolean, available?: boolean, autoResolved?: {provider: string, model: string}}} @private - Model the composer's Enrich button uses. explicit=false means Automatic, the default model; available=false on an explicit choice means it cannot serve and Automatic stands in. */
    this.enrichModel = { explicit: false };
    /** @type {number} @private - Counts re-reads of the model choices and saves of one, so a re-read that was overtaken is dropped. */
    this._choicesGeneration = 0;
  }

  /**
   * Receive the shared loadConfig() payload: store the providers and the four
   * model choices and (on a full render) draw the rows.
   * @param {{providers: any[], defaultModel: {provider: string, model: string, thinking?: string, serviceTier?: string, explicit?: boolean}, cheapModel?: {provider?: string, model?: string, thinking?: string, serviceTier?: string, explicit?: boolean, disabled?: boolean, autoResolved?: {provider: string, model: string}}|null, decisionModel?: {provider?: string, model?: string, explicit?: boolean, available?: boolean}|null, enrichModel?: import('../../services/settings-api.js').ModelChoice|null}} data
   * @param {boolean} renderFields
   */
  onConfigLoaded(data, renderFields) {
    this.providers = data.providers;
    this.defaultModel = data.defaultModel;
    if (data.cheapModel) this.cheapModel = data.cheapModel;
    if (data.decisionModel) this.decisionModel = data.decisionModel;
    if (data.enrichModel) this.enrichModel = data.enrichModel;
    if (renderFields) {
      this._fieldsRendered = true;
      this._renderModelRows();
    }
  }

  /**
   * Re-read the default, cheap, decision and enrich models and redraw their rows. A
   * failed read keeps the value held; a read overtaken by a newer one or by a
   * save is dropped. While a picker is open the rows are left alone and
   * redrawn when it closes.
   * @returns {Promise<void>}
   * @protected
   */
  async _refreshChoices() {
    const generation = ++this._choicesGeneration;
    const held = this.currentModelChoices();
    const [defaultModel, cheapModel, decisionModel, enrichModel] = await Promise.all([
      settingsApi.getDefaultModel({ fallback: held.defaultModel }),
      settingsApi.getCheapModel({ fallback: held.cheapModel }),
      settingsApi.getDecisionModel({ fallback: held.decisionModel }),
      settingsApi.getEnrichModel({ fallback: held.enrichModel }),
    ]);
    if (generation !== this._choicesGeneration) return;
    this.defaultModel = defaultModel || held.defaultModel;
    this.cheapModel = cheapModel || held.cheapModel;
    this.decisionModel = decisionModel || held.decisionModel;
    this.enrichModel = enrichModel || held.enrichModel;
    this._redrawUnlessPicking();
  }

  /**
   * Draw the default, cheap, decision and enrich model rows.
   * @protected
   */
  _drawModelRows() {
    this.renderDefaultModelField();
    this.renderCheapModelField();
    this.renderDecisionModelField();
    this.renderEnrichModelField();
  }

  /**
   * The four model choices this tab holds — what the panel's config load keeps
   * when a re-read of one fails, rather than blanking a picker already drawn.
   * @returns {{defaultModel: import('../../services/settings-api.js').ModelChoice, cheapModel: import('../../services/settings-api.js').ModelChoice, decisionModel: import('../../services/settings-api.js').ModelChoice, enrichModel: import('../../services/settings-api.js').ModelChoice}} The current choices.
   */
  currentModelChoices() {
    return { defaultModel: this.defaultModel, cheapModel: this.cheapModel, decisionModel: this.decisionModel, enrichModel: this.enrichModel };
  }

  /**
   * Render the "Default model" row: the model new conversations are seeded
   * with. The picker's bottom row ("Automatic") clears the stored value and
   * lets the server pick a preferred available model.
   */
  renderDefaultModelField() {
    this._renderModelRow({
      containerId: '#default-model-field-container',
      nameLabel: t('Default model for new conversations'),
      current: this.defaultModel || { provider: '', model: '', explicit: false },
      offeredProviders: () => this._chatProviders(),
      statusText: (ref) => this._defaultModelStatusText(ref),
      onSave: (config) => this._saveDefaultModel(config),
    });
  }

  /**
   * Render the "Cheap model" row. "Automatic" clears the stored value and
   * derives one from the model in use.
   *
   * The label is bare because the section heading and its description already
   * say what a cheap model is and what uses it; only the "Automatic" half needs
   * explaining on the row itself.
   */
  renderCheapModelField() {
    this._renderModelRow({
      containerId: '#cheap-model-field-container',
      nameLabel: t('Cheap model'),
      description: t('"Automatic" derives one from the model in use.'),
      current: this.cheapModel || { explicit: false },
      offeredProviders: () => this._chatProviders(),
      // The one row with a third state. Turning it off is a real answer — the
      // tasks it runs are optional — and recording it is what stops the server
      // deriving a model anyway, and stops it mentioning that it can't.
      offLabel: t('Off — no cheap model'),
      statusText: (ref) => this._cheapModelStatusText(ref),
      onSave: (config) => this._saveCheapModel(config),
    });
  }

  /**
   * Render the "Decision model" row: the model that answers yes/no and choice
   * questions where a chat model would only be asked for a verdict. "Automatic"
   * means none is chosen, and the cheap model does the job.
   *
   * The picker offers only providers that make decisions, and nothing is ever
   * derived: a decision model is a different kind of thing, billed to its own
   * account, so it is used only once the user has picked one.
   */
  renderDecisionModelField() {
    this._renderModelRow({
      containerId: '#decision-model-field-container',
      nameLabel: t('Decision model'),
      description: t('"Automatic" uses the cheap model instead.'),
      current: this.decisionModel || { explicit: false },
      offeredProviders: () => this._decisionProviders(),
      statusText: (ref) => this._decisionModelStatusText(ref),
      onSave: (config) => this._saveDecisionModel(config),
    });
  }

  /**
   * Render the "Enrich model" row: the model the composer's Enrich button
   * rewrites a prompt with. "Automatic" is the default model, at its lowest
   * reasoning level — never the cheap model, whose rewrites add too little.
   */
  renderEnrichModelField() {
    this._renderModelRow({
      containerId: '#enrich-model-field-container',
      nameLabel: t('Enrich model'),
      description: t('"Automatic" uses your default model.'),
      current: this.enrichModel || { explicit: false },
      offeredProviders: () => this._chatProviders(),
      statusText: (ref) => this._enrichModelStatusText(ref),
      onSave: (config) => this._saveEnrichModel(config),
    });
  }

  /**
   * Persist the chosen enrich model. A null config clears it (Automatic).
   *
   * Applied optimistically, and put back as it was if the save fails — same
   * contract as the other model rows. Re-read afterwards, since whether the
   * pick can serve and what Automatic resolves to are the server's answers.
   * @param {import('../../model/model-config.js').ModelConfigShape} config
   * @private
   */
  async _saveEnrichModel(config) {
    const previous = this.enrichModel;
    // A re-read of the choices already in flight predates this one.
    this._choicesGeneration++;
    const body = this._modelRowBody(config);
    this.enrichModel = {
      provider: body.provider,
      model: body.model,
      thinking: body.thinking || '',
      explicit: !!(body.provider && body.model),
    };
    this.renderEnrichModelField();
    try {
      // Out-of-band completions never forward a serving tier.
      /** @type {{provider: string, model: string, thinking?: string}} */
      const choice = { provider: body.provider, model: body.model };
      if (body.thinking) choice.thinking = body.thinking;
      await settingsApi.setEnrichModel(choice);
      this.enrichModel = await settingsApi.getEnrichModel({ fallback: this.enrichModel }) || { explicit: false };
      this.renderEnrichModelField();
    } catch (err) {
      console.error('[SettingsPanel] Failed to save enrich model:', err);
      this.enrichModel = previous;
      this.renderEnrichModelField();
      await showAlert(t('Couldn\'t save the enrich model.\n\n{error}', { error: errorText(err) }), t('Error'));
    }
  }

  /**
   * The enrich row's status line: what Automatic currently means, or, for an
   * explicit pick that cannot serve, that Automatic is standing in for it.
   * @param {import('../../services/settings-api.js').ModelChoice} ref
   * @returns {string} short status describing the current enrich-model state
   * @private
   */
  _enrichModelStatusText(ref) {
    if (!ref || !ref.explicit) {
      const auto = ref && ref.autoResolved;
      if (auto && auto.provider && auto.model) {
        return t('Auto — currently {model}.', { model: modelLabelFromList(this.providers, auto.provider, auto.model) });
      }
      return t('Auto — no provider is configured yet.');
    }
    if (ref.available === false) return t('Unavailable right now — your default model is used instead.');
    return this._explicitModelStatusText(ref);
  }

  /**
   * Persist the chosen cheap model: a config pins it, null is Automatic, and
   * the picker's Off sentinel records that the user wants none at all.
   *
   * Off is sent as its own flag rather than as the empty pair, because the
   * empty pair is Automatic — stored that way, "no cheap model" would be read
   * back as "pick me one", which is the opposite instruction.
   *
   * Applied optimistically — the row repaints before the request lands, and is
   * put back as it was if the save fails, so the chip never shows a choice the
   * server rejected.
   * @param {import('../../model/model-config.js').ModelConfigShape} config
   * @private
   */
  async _saveCheapModel(config) {
    const previous = this.cheapModel;
    // A re-read of the choices already in flight predates this one.
    this._choicesGeneration++;
    const off = /** @type {any} */ (config) === MODEL_PICKER_OFF || !!(/** @type {any} */ (config)?.off);
    const body = off ? { provider: '', model: '', disabled: true } : this._modelRowBody(config);
    this.cheapModel = {
      provider: body.provider,
      model: body.model,
      thinking: /** @type {any} */ (body).thinking || '',
      serviceTier: /** @type {any} */ (body).serviceTier || '',
      explicit: !!(body.provider && body.model),
      disabled: off,
    };
    this.renderCheapModelField();
    try {
      await settingsApi.setCheapModel(body);
      // Cleared to Automatic: re-fetch so the auto-derived name in the status
      // line is the one the server actually resolved. Off needs no such trip —
      // there is nothing for the server to have derived.
      if (!off && (!body.provider || !body.model)) {
        this.cheapModel = await settingsApi.getCheapModel({ fallback: null }) || { explicit: false };
        this.renderCheapModelField();
      }
    } catch (err) {
      console.error('[SettingsPanel] Failed to save cheap model:', err);
      this.cheapModel = previous;
      this.renderCheapModelField();
      await showAlert(t('Couldn\'t save the cheap model.\n\n{error}', { error: errorText(err) }), t('Error'));
    }
  }

  /**
   * Persist the chosen decision model. A null config clears it (Automatic), so
   * the cheap model is used again.
   *
   * Applied optimistically, and put back as it was if the save fails — same
   * contract as the other model rows.
   * @param {import('../../model/model-config.js').ModelConfigShape} config
   * @private
   */
  async _saveDecisionModel(config) {
    const previous = this.decisionModel;
    // A re-read of the choices already in flight predates this one.
    this._choicesGeneration++;
    const body = this._modelRowBody(config);
    this.decisionModel = {
      provider: body.provider,
      model: body.model,
      explicit: !!(body.provider && body.model),
    };
    this.renderDecisionModelField();
    try {
      // A decision model has no reasoning level or serving tier to send.
      await settingsApi.setDecisionModel({ provider: body.provider, model: body.model });
      // Re-read so the row reflects whether the server can actually serve the
      // pick, which only it knows.
      this.decisionModel = await settingsApi.getDecisionModel({ fallback: this.decisionModel }) || { explicit: false };
      this.renderDecisionModelField();
    } catch (err) {
      console.error('[SettingsPanel] Failed to save decision model:', err);
      this.decisionModel = previous;
      this.renderDecisionModelField();
      await showAlert(t('Couldn\'t save the decision model.\n\n{error}', { error: errorText(err) }), t('Error'));
    }
  }

  /**
   * The decision row's status line. With nothing chosen it says what runs
   * instead, since "Automatic" here is not a model being derived but the cheap
   * model standing in.
   * @param {{provider?: string, model?: string, explicit?: boolean}} ref
   * @returns {string} short status describing the current decision-model state
   * @private
   */
  _decisionModelStatusText(ref) {
    if (!ref || !ref.explicit) {
      return this._decisionProviders().some((/** @type {any} */ p) => p.available)
        ? t('Automatic — the cheap model is used.')
        : t('Automatic — the cheap model is used. Add a decision model in Providers.');
    }
    return this._explicitModelStatusText(ref);
  }

  /**
   * @param {{provider: string, model: string, explicit?: boolean, autoResolved?: {provider: string, model: string}}} ref
   * @returns {string} short status describing the current default-model state
   * @private
   */
  _defaultModelStatusText(ref) {
    if (!ref || !ref.explicit) {
      if (ref && ref.provider && ref.model) {
        return t('Auto — currently {model}.', { model: modelLabelFromList(this.providers, ref.provider, ref.model) });
      }
      return t('Auto — no provider is configured yet.');
    }
    return this._explicitModelStatusText(ref);
  }

  /**
   * The cheap row's status line, which has three states to tell apart. "Auto"
   * with nothing resolved is the one that matters: it is a provider offering no
   * cheap tier, and describing that as a derived model would leave the tasks
   * silently not running with nothing on screen to suggest it.
   * @param {{provider?: string, model?: string, explicit?: boolean, disabled?: boolean, autoResolved?: {provider: string, model: string}}} ref
   * @returns {string} short status describing the current cheap-model state
   * @private
   */
  _cheapModelStatusText(ref) {
    if (ref && ref.disabled) return t('Off — background tasks won\'t run.');
    if (!ref || !ref.explicit) {
      const auto = ref && ref.autoResolved;
      if (auto && auto.provider && auto.model) {
        return t('Auto — currently {model}.', { model: modelLabelFromList(this.providers, auto.provider, auto.model) });
      }
      return t('Auto — nothing available for this provider.');
    }
    return this._explicitModelStatusText(ref);
  }

  /**
   * Persist the chosen default model. A null config clears it (Automatic).
   *
   * Applied optimistically, and reverted if the save fails — same contract as
   * the cheap model's row.
   * @param {import('../../model/model-config.js').ModelConfigShape} config
   * @private
   */
  async _saveDefaultModel(config) {
    const previous = this.defaultModel;
    // A re-read of the choices already in flight predates this one.
    this._choicesGeneration++;
    const body = this._modelRowBody(config);
    this.defaultModel = {
      provider: body.provider,
      model: body.model,
      thinking: body.thinking || '',
      serviceTier: body.serviceTier || '',
      explicit: !!(body.provider && body.model),
    };
    this.renderDefaultModelField();
    try {
      await settingsApi.setDefaultModel(body);
      // Displays that fall back to the default (the sidebar's Usage card, when
      // no conversation is on screen) read a cached copy of the server's answer.
      defaultModelCache.invalidate();
    } catch (err) {
      console.error('[SettingsPanel] Failed to save default model:', err);
      this.defaultModel = previous;
      this.renderDefaultModelField();
      await showAlert(t('Couldn\'t save the default model.\n\n{error}', { error: errorText(err) }), t('Error'));
    }
  }
}
