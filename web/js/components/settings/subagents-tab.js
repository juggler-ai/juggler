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

import { errorText } from '../../../sdk/lib/error-utils.js';
import { buildToggleRow } from './notifications-tab.js';
import { buildSelectRow } from './appearance-tab.js';
import {
  agentConversationsCopySettings,
  setAgentConversationsCopySettings,
  agentConversationsInheritModel,
  setAgentConversationsInheritModel,
  agentConversationsInheritStrategy,
  setAgentConversationsInheritStrategy,
} from '../../services/agent-conversation-settings.js';
import * as settingsApi from '../../services/settings-api.js';
import { showAlert } from '../modal-dialog.js';
import { getAppSession } from '../../utils/app-session.js';
import { t, markForTranslation } from '../../../sdk/lib/i18n.js';
import { ModelRowsTab } from './model-rows-tab.js';
import { appendMillionTokensField } from './number-field.js';

/**
 * "Sub-agents" tab (id `sub-agents`): everything about work an agent hands
 * off — the models it may ask for (standard, advanced, and how far it may
 * choose), what a conversation it opens takes from the one that opened it,
 * and the two limits on what delegated work may spend.
 *
 * The tier rows read their own choices (GET /api/standard-model and
 * /api/advanced-model) and persist via PUT to the same routes; the agent choice
 * comes with the settings document (onSettingsChanged) and persists via PUT
 * /api/settings; the copy switch is the project's, in session metadata; the
 * limits persist via PUT /api/config.
 */
export class SubagentsTab extends ModelRowsTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    super(host);
    /** @type {object} @private */
    this.config = {};
    /** @type {Record<'standard'|'advanced', import('../../services/settings-api.js').ModelChoice>} @private - The models an agent gets when it asks for a tier. explicit=false means Automatic, which follows the conversation that asks and so names no model. */
    this.tierModels = { standard: { explicit: false }, advanced: { explicit: false } };
    /** @type {string} @private - How far agents may choose a model: 'off', 'cheap-standard' or 'any' (settings.json models.agentChoice; empty reads as 'cheap-standard'). */
    this.agentChoice = 'cheap-standard';
    /** @type {number} @private - Counts re-reads of the tier models and saves in this section, so a re-read that was overtaken is dropped. */
    this._agentModelsGeneration = 0;
  }

  /**
   * Receive the shared loadConfig() payload and (on a full render) draw the
   * tab. The tier rows are not part of the shared load: drawn with what is
   * held, then filled in by their own read.
   * @param {{config: object, providers: any[]}} data
   * @param {boolean} renderFields
   */
  onConfigLoaded(data, renderFields) {
    this.config = data.config;
    this.providers = data.providers;
    if (renderFields) {
      this._fieldsRendered = true;
      this._renderModelRows();
      void this._refreshChoices();
      this.renderCopySettingsField();
      this.renderLimits();
    }
  }

  /**
   * The settings document arrived or changed, here or in another window: take
   * how far agents may choose a model from it. The select is left alone while
   * it has focus, so a choice being made is not taken away.
   * @param {any} settings - The whole settings document.
   */
  onSettingsChanged(settings) {
    this.agentChoice = settings?.models?.agentChoice || 'cheap-standard';
    const select = this.host.querySelector('#agent-model-choice-select');
    if (select && document.activeElement !== select) /** @type {HTMLSelectElement} */ (select).value = this.agentChoice;
  }

  /**
   * Re-read the standard and advanced models and redraw their rows: on load,
   * and on every provider push, which also brings in a tier set in another
   * window. A failed read keeps what is held, a read overtaken by a newer one or
   * by a save is dropped, and an open picker defers the redraw until it closes.
   * @returns {Promise<void>}
   * @protected
   */
  async _refreshChoices() {
    const generation = ++this._agentModelsGeneration;
    const [standard, advanced] = await Promise.all([
      settingsApi.getTierModel('standard', { fallback: this.tierModels.standard }),
      settingsApi.getTierModel('advanced', { fallback: this.tierModels.advanced }),
    ]);
    if (generation !== this._agentModelsGeneration) return;
    this.tierModels = { standard: standard || this.tierModels.standard, advanced: advanced || this.tierModels.advanced };
    this._redrawUnlessPicking();
  }

  /**
   * Draw the delegated-work section: the choice row and the two tier rows.
   * @protected
   */
  _drawModelRows() {
    this._renderAgentChoiceRow();
    this._renderTierModelRow('standard');
    this._renderTierModelRow('advanced');
  }

  /**
   * Render the "Let agents choose a model" row: how far an agent may pick the
   * model of a thread or conversation it starts. Persists to settings.json
   * (models.agentChoice) via PUT /api/settings, which the server reads on each
   * request, and is put back as it was if the save fails.
   * @private
   */
  _renderAgentChoiceRow() {
    const container = this.host.querySelector('#agent-model-choice-container');
    if (!container) return;
    container.innerHTML = '';

    const row = document.createElement('div');
    row.className = 'settings-group provider-field';

    const infoColumn = document.createElement('div');
    infoColumn.className = 'provider-info';
    const name = document.createElement('div');
    name.className = 'provider-name';
    name.textContent = t('Let agents choose a model');
    const desc = document.createElement('div');
    desc.className = 'provider-description';
    desc.textContent = t('"Cheap and standard models" lets agents run work they start on your cheap or standard model. Unless you set those, neither costs more than a model you chose.');
    infoColumn.appendChild(name);
    infoColumn.appendChild(desc);

    const controlColumn = document.createElement('div');
    controlColumn.className = 'provider-control';
    const select = document.createElement('select');
    select.className = 'settings-select field-input';
    select.id = 'agent-model-choice-select';
    /** @type {Array<[string, string]>} */
    const choices = [
      ['off', t('Off — always their own model')],
      ['cheap-standard', t('Cheap and standard models')],
      ['any', t('Any model')],
    ];
    for (const [value, label] of choices) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = this.agentChoice;
    select.addEventListener('change', () => void this._saveAgentChoice(select.value));
    controlColumn.appendChild(select);

    row.appendChild(infoColumn);
    row.appendChild(controlColumn);
    container.appendChild(row);
  }

  /**
   * Persist how far agents may choose a model. Applied optimistically and put
   * back as it was if the save fails.
   * @param {string} choice - 'off', 'cheap-standard' or 'any'.
   * @private
   */
  async _saveAgentChoice(choice) {
    const previous = this.agentChoice;
    // A re-read of the section already in flight predates this one.
    this._agentModelsGeneration++;
    this.agentChoice = choice;
    try {
      await settingsApi.updateSettings({ models: { agentChoice: choice } });
    } catch (err) {
      console.error('[SettingsPanel] Failed to save the agent model choice:', err);
      this.agentChoice = previous;
      this._renderAgentChoiceRow();
      await showAlert(t('Couldn\'t save which models agents may choose.\n\n{error}', { error: errorText(err) }), t('Error'));
    }
  }

  /**
   * Render the Standard or Advanced model row: what an agent gets when it asks
   * for that tier. On "Automatic" either tier follows the conversation that
   * asks — standard stepping a premium model down to its vendor's everyday one
   * — so there is no one model for the status line to name, and an agent never
   * spends more than a model the user chose. Persists via PUT
   * /api/standard-model or /api/advanced-model.
   * @param {'standard'|'advanced'} tier
   * @private
   */
  _renderTierModelRow(tier) {
    const standard = tier === 'standard';
    this._renderModelRow({
      containerId: `#${tier}-model-field-container`,
      nameLabel: standard ? t('Standard model') : t('Advanced model'),
      description: standard
        ? t('For everyday work. "Automatic" uses the conversation\'s model, or its vendor\'s everyday model in place of a premium one.')
        : t('For hard reasoning and design. "Automatic" uses the model the conversation is on.'),
      current: this.tierModels[tier] || { explicit: false },
      offeredProviders: () => this._chatProviders(),
      statusText: (ref) => this._tierModelStatusText(ref),
      onSave: (config) => this._saveTierModel(tier, config),
    });
  }

  /**
   * A tier row's status line. Automatic names no model: it follows whichever
   * conversation asks.
   * @param {import('../../services/settings-api.js').ModelChoice} ref
   * @returns {string} short status describing the tier's current state
   * @private
   */
  _tierModelStatusText(ref) {
    if (!ref || !ref.explicit) return t('Auto — follows the conversation\'s model.');
    return this._explicitModelStatusText(/** @type {{provider?: string, model?: string}} */ (ref));
  }

  /**
   * Persist a tier's model. A null config clears it (Automatic), after which
   * the row re-reads what Automatic now resolves to. Applied optimistically and
   * put back as it was if the save fails — same contract as the other rows.
   * @param {'standard'|'advanced'} tier
   * @param {import('../../model/model-config.js').ModelConfigShape} config
   * @private
   */
  async _saveTierModel(tier, config) {
    const previous = this.tierModels[tier];
    // A re-read of the section already in flight predates this one.
    this._agentModelsGeneration++;
    const body = this._modelRowBody(config);
    this.tierModels = {
      ...this.tierModels,
      [tier]: {
        provider: body.provider,
        model: body.model,
        thinking: body.thinking || '',
        serviceTier: body.serviceTier || '',
        explicit: !!(body.provider && body.model),
      },
    };
    this._renderTierModelRow(tier);
    try {
      await settingsApi.setTierModel(tier, body);
      if (!body.provider || !body.model) {
        const reread = await settingsApi.getTierModel(tier, { fallback: null });
        this.tierModels = { ...this.tierModels, [tier]: reread || { explicit: false } };
        this._renderTierModelRow(tier);
      }
    } catch (err) {
      console.error(`[SettingsPanel] Failed to save the ${tier} model:`, err);
      this.tierModels = { ...this.tierModels, [tier]: previous };
      this._renderTierModelRow(tier);
      await showAlert(tier === 'standard'
        ? t('Couldn\'t save the standard model.\n\n{error}', { error: errorText(err) })
        : t('Couldn\'t save the advanced model.\n\n{error}', { error: errorText(err) }), t('Error'));
    }
  }

  /**
   * Render what a conversation the agent opens takes from the one that opened
   * it: its model and its strategy (each the opener's or the new-conversation
   * default), and a switch for its system prompt, permissions and skills. The
   * project's, persisted to session metadata.
   */
  renderCopySettingsField() {
    const container = this.host.querySelector('#agent-conversations-form');
    if (!container) return;
    container.innerHTML = '';
    const session = getAppSession();

    const model = buildSelectRow({
      id: 'agent-conversations-model-select',
      name: t('Model'),
      description: t('A model the agent asks for when it opens the conversation takes the place of either.'),
      options: [
        { value: 'inherit', label: markForTranslation('The opening conversation\'s model') },
        { value: 'default', label: markForTranslation('The default model for new conversations') },
      ],
      value: agentConversationsInheritModel(session) ? 'inherit' : 'default',
    });
    model.select.addEventListener('change', () =>
      setAgentConversationsInheritModel(getAppSession(), model.select.value === 'inherit'));
    container.appendChild(model.row);

    const strategy = buildSelectRow({
      id: 'agent-conversations-strategy-select',
      name: t('Strategy'),
      description: t('These conversations run on their own and never report back, so a strategy such as ' +
        'YOLO, which skips approvals, is carried into them only if you choose the opening conversation\'s.'),
      options: [
        { value: 'default', label: markForTranslation('The default strategy for new conversations') },
        { value: 'inherit', label: markForTranslation('The opening conversation\'s strategy') },
      ],
      value: agentConversationsInheritStrategy(session) ? 'inherit' : 'default',
    });
    strategy.select.addEventListener('change', () =>
      setAgentConversationsInheritStrategy(getAppSession(), strategy.select.value === 'inherit'));
    container.appendChild(strategy.row);

    const { row } = buildToggleRow(
      t('Copy the system prompt, permissions and skills'),
      t('When the agent opens a new conversation, it starts with the system prompt and permissions ' +
      'of the conversation that opened it, with the same skills loaded. Turn this off to start ' +
      'them from your new conversation defaults instead.'),
      agentConversationsCopySettings(session),
      (on) => setAgentConversationsCopySettings(getAppSession(), on),
    );
    container.appendChild(row);
  }

  /**
   * Render the two limits on delegated work: the per-run budget of a delegated
   * child (weighted input tokens, worker/run_budget.go) and the conversation
   * spend ceiling (NEW input tokens across all threads, worker/spend.go). Both
   * are stored in tokens and shown in millions — the figure people reason about
   * is "twenty million", and a field asking them to count zeroes invites the
   * slip that switches the guard off. Both persist to credentials.json via PUT
   * /api/config; the server reads them live.
   */
  renderLimits() {
    const container = this.host.querySelector('#subagent-limits-form');
    if (!container) return;
    container.innerHTML = '';

    appendMillionTokensField(container, this.config, {
      name: t('Per run (million tokens)'),
      description: t(
        'How much input a sub-agent may use each time it is called before it has to ' +
        'stop and report. Input read from cache counts at a tenth, and a run also ends ' +
        'after 100 model calls per million. Only affects threads an agent started. ' +
        'Blank for the default (1), 0 for no limit.'),
      inputId: 'run-budget-input',
      defaultMillions: 1,
      configKey: 'runBudgetTokens',
      requestKey: 'run_budget_tokens',
      savedText: (value) => (value === '0'
        ? t('Saved. No per-run limit.')
        : t('Saved. Sub-agents report after {value}M per run.', { value })),
      defaultText: () => t('Saved. Using the default (1M).'),
      failureLog: 'run budget',
    });

    appendMillionTokensField(container, this.config, {
      name: t('Per conversation (million tokens)'),
      description: t(
        'Total new input a conversation may use across all its threads; input read ' +
        'from cache is not counted. Once it is reached, sub-agents are asked to report ' +
        'and no new ones can start. Your own turns keep running. ' +
        'Blank for the default (10), 0 for no limit.'),
      inputId: 'spend-limit-input',
      defaultMillions: 10,
      configKey: 'spendLimitTokens',
      requestKey: 'spend_limit_tokens',
      savedText: (value) => (value === '0'
        ? t('Saved. No conversation limit.')
        : t('Saved. Sub-agents stop past {value}M per conversation.', { value })),
      defaultText: () => t('Saved. Using the default (10M).'),
      failureLog: 'spend ceiling',
    });
  }
}
