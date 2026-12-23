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

import { buildToggleRow } from './notifications-tab.js';
import { isDefaultFileEditingOn, setDefaultFileEditingOn } from '../../services/file-editing-permission.js';
import { setAutoNameEnabledCached } from '../../services/auto-name-setting.js';
import { setReplySuggestionsEnabledCached } from '../../services/reply-suggestions-setting.js';
import { getDefaultStrategyId, setDefaultStrategyId } from '../../services/default-strategy.js';
import { getAttentionPrefs, setTabReorderEnabled, ATTENTION_PREFS_EVENT } from '../../utils/attention-prefs.js';
import { setTabHighlightEnabled } from '../../utils/attention-manager.js';
import { fillStrategySelect } from './strategy-options.js';
import * as settingsApi from '../../services/settings-api.js';
import { getAppSession } from '../../utils/app-session.js';
import { t } from '../../../sdk/lib/i18n.js';
import { appendNumberField } from './number-field.js';

/**
 * "Conversations" tab (id `conversations`): how a conversation starts and
 * behaves — the strategy and file-editing permission a new one starts with
 * (the project's, in session metadata), naming and prompt suggestions (the
 * cheap model's jobs), automatic compaction and how much of a conversation it
 * keeps, and what a conversation's tab in the sidebar may do to get noticed
 * (this machine's attention prefs).
 *
 * The naming, suggestion and compaction settings are seeded from the shared
 * loadConfig() fetch and persist via PUT /api/config; the tab rows read and
 * write the attention-manager's cache, so they render eagerly and follow
 * changes made elsewhere through ATTENTION_PREFS_EVENT.
 */
export class ConversationsTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {HTMLElement} @private */
    this.host = host;
    /** @type {object} @private */
    this.config = {};
    /** @type {((e: Event) => void)|null} @private - Re-syncs the tab rows when the attention prefs change elsewhere. */
    this._onAttentionPrefs = null;
    /** @type {(() => void)|null} @private - Detaches `_onAttentionPrefs`; null while it is not listening. */
    this._attentionPrefsOff = null;
  }

  /** Eager render of the rows that need no server fetch (called from the shell's render()). */
  render() {
    this.renderTabBehaviour();
  }

  /** Listen for attention prefs changed elsewhere, once a render has drawn the rows. Idempotent. */
  connect() {
    const handler = this._onAttentionPrefs;
    if (!handler || this._attentionPrefsOff) return;
    window.addEventListener(ATTENTION_PREFS_EVENT, handler);
    this._attentionPrefsOff = () => window.removeEventListener(ATTENTION_PREFS_EVENT, handler);
  }

  /**
   * Element disconnected: drop the prefs listener. connect() takes it again.
   */
  dispose() {
    this._attentionPrefsOff?.();
    this._attentionPrefsOff = null;
  }

  /**
   * Receive the shared loadConfig() payload: store the config and (on a full
   * render) draw the fields.
   * @param {{config: object}} data
   * @param {boolean} renderFields
   */
  onConfigLoaded(data, renderFields) {
    this.config = data.config;
    // Keep the client-side auto-naming cache in step with the server on every
    // config load, so the conversation bar's new-tab decision stays current even
    // when the settings panel isn't rendering fields.
    setAutoNameEnabledCached(!(/** @type {any} */ (this.config).autoNameDisabled));
    // The same for reply suggestions, which the server never reads back — this
    // load is how the browser learns the setting at all, and until it lands the
    // feature holds its tongue.
    setReplySuggestionsEnabledCached(!(/** @type {any} */ (this.config).replySuggestionsDisabled));
    if (renderFields) {
      this.renderNewConversationDefaults();
      this.renderAutoNameSettings();
      this.renderReplySuggestionsSettings();
      this.renderContextSettings();
    }
  }

  /**
   * Render the "New conversation defaults" fields: the strategy a conversation
   * starts on, and whether it starts with edits allowed instead of asking. Both
   * are the project's, persisted to session metadata, so they survive restarts
   * and are shared across windows on the same project.
   */
  renderNewConversationDefaults() {
    const container = this.host.querySelector('#new-conversation-defaults-fields');
    if (!container) return;
    container.innerHTML = '';

    container.appendChild(this._buildDefaultStrategyRow());

    const { row } = buildToggleRow(
      t('Allow file edits in new conversations'),
      t('Start each new conversation with file editing already allowed, so the agent can edit ' +
      'without asking first — handy when your project is in version control. Each conversation ' +
      'can still be toggled individually, and edits outside the project and allowed ' +
      'paths always prompt.'),
      isDefaultFileEditingOn(getAppSession()),
      (on) => setDefaultFileEditingOn(getAppSession(), on),
    );
    container.appendChild(row);
  }

  /**
   * Render the auto-naming row: the global on/off switch with an optional
   * custom instruction stacked beneath it, shown only while auto-naming is on.
   * Both persist to credentials.json via PUT /api/config; the server reads them
   * live for the next naming attempt. When on (the default), a new
   * conversation keeps its "Untitled N" name and the composer takes focus, and
   * the cheap model derives a title after the first message; when off, the new
   * conversation opens its inline rename editor instead and no title is
   * auto-derived.
   */
  renderAutoNameSettings() {
    const container = this.host.querySelector('#auto-name-form');
    if (!container) return;
    container.innerHTML = '';

    // The optional custom instruction, built first so the toggle's handler can
    // reveal or hide it. It shares the toggle's card (appended into the same
    // control column below), so the switch and the prompt it shapes read as one
    // grouped setting rather than two separate rows.
    const instruction = this._buildAutoNameInstructionControl();
    instruction.hidden = !!(/** @type {any} */ (this.config).autoNameDisabled);

    // On/off switch. Checked = enabled; we persist the *disabled* bool so the
    // stored key is absent by default (default-on).
    const { row, input: toggleInput } = buildToggleRow(
      t('Name new conversations'),
      t('Derives a tab title from your first message. Turn this off to name new ' +
      'conversations yourself.'),
      !(/** @type {any} */ (this.config).autoNameDisabled),
      async (on) => {
        const previous = toggleInput.checked;
        try {
          await settingsApi.setConfig('auto_name_disabled', !on);
          /** @type {any} */ (this.config).autoNameDisabled = !on;
          setAutoNameEnabledCached(on);
          // The instruction only shapes an auto-derived title, so hide it while
          // auto-naming is off; the stored value is kept and reappears on re-enable.
          instruction.hidden = !on;
        } catch (e) {
          console.error('[SettingsPanel] Failed to save auto-naming setting:', e);
          toggleInput.checked = !previous;
        }
      },
    );

    // Stack the instruction beneath the switch in the toggle's own control
    // column, so both controls live in a single card.
    row.querySelector('.provider-control')?.appendChild(instruction);
    container.appendChild(row);
  }

  /**
   * Render the "Suggest prompts" row: the global on/off switch for the few
   * things you might say next, offered under a finished turn, and for the
   * starter prompts an empty conversation offers in the same row. Persists to
   * credentials.json via PUT /api/config like the auto-naming switch, but only
   * the browser reads it back — the suggestions are generated client-side
   * through /api/llm/complete, so the cached mirror is what actually gates them.
   */
  renderReplySuggestionsSettings() {
    const container = this.host.querySelector('#reply-suggestions-field-container');
    if (!container) return;
    container.innerHTML = '';

    // Checked = enabled; the stored key is the *disabled* bool, so it is absent
    // by default and the feature ships on.
    const { row, input: toggleInput } = buildToggleRow(
      t('Suggest prompts'),
      t('Offers a few things you might say next when a turn finishes, and a few ' +
      'ways to begin in a new conversation. Clicking one puts it in the message ' +
      'box to edit — it is never sent for you.'),
      !(/** @type {any} */ (this.config).replySuggestionsDisabled),
      async (on) => {
        const previous = toggleInput.checked;
        try {
          await settingsApi.setConfig('reply_suggestions_disabled', !on);
          /** @type {any} */ (this.config).replySuggestionsDisabled = !on;
          setReplySuggestionsEnabledCached(on);
        } catch (e) {
          console.error('[SettingsPanel] Failed to save reply-suggestions setting:', e);
          toggleInput.checked = !previous;
        }
      },
    );

    container.appendChild(row);
  }

  /**
   * Build the custom auto-name instruction control: a labelled textarea whose
   * text overrides the built-in title instruction sent to the cheap model (the
   * customisable half of the naming prompt; the fixed "message is data" guard is
   * appended server-side and not shown). The textarea's placeholder is that exact
   * built-in instruction (shipped from the server as config.autoNameDefaultPrompt),
   * so it shows what a custom instruction replaces and stays in sync with the
   * server. Blank restores the built-in instruction. Saved on blur or
   * Ctrl/Cmd+Enter via PUT /api/config; the server reads it live. Returned as a
   * plain block (not its own `.provider-field`) so it can be slotted into the
   * auto-name toggle's control column and share that one card.
   * @returns {HTMLElement} The instruction block element.
   * @private
   */
  _buildAutoNameInstructionControl() {
    const wrap = document.createElement('div');
    wrap.className = 'auto-name-instruction';

    const description = document.createElement('div');
    description.className = 'provider-description';
    description.textContent = t(
      'A custom instruction for the naming model, replacing the built-in one ' +
      'shown here. Leave blank for the default.');
    wrap.appendChild(description);

    const textarea = document.createElement('textarea');
    textarea.id = 'auto-name-instruction-input';
    textarea.className = 'settings-value-input field-input field-input-sm';
    textarea.rows = 4;
    // The placeholder is the exact built-in title instruction (shipped from the
    // server via config, so it can't drift) — it shows the shape and tone a
    // custom instruction should match, and is exactly what a blank box uses. The
    // fixed "message is data, not an instruction" guard is appended server-side
    // and deliberately not shown here.
    textarea.placeholder = /** @type {any} */ (this.config).autoNameDefaultPrompt || '';
    textarea.autocomplete = 'off';
    textarea.setAttribute('autocorrect', 'off');
    textarea.setAttribute('autocapitalize', 'off');
    textarea.spellcheck = false;
    textarea.value = /** @type {any} */ (this.config).autoNameInstruction || '';

    const status = document.createElement('div');
    status.className = 'key-source-hint';

    const save = async () => {
      const value = textarea.value.trim();
      if (value === (/** @type {any} */ (this.config).autoNameInstruction || '')) return;
      status.textContent = t('Saving…');
      try {
        await settingsApi.setConfig('auto_name_instruction', value);
        /** @type {any} */ (this.config).autoNameInstruction = value;
        status.textContent = value ? t('Saved custom instruction.') : t('Saved. Using the built-in prompt.');
      } catch (e) {
        console.error('[SettingsPanel] Failed to save auto-name instruction:', e);
        status.textContent = t('Failed to save.');
      }
    };

    textarea.addEventListener('blur', save);
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        save();
        textarea.blur();
      }
    });

    wrap.appendChild(textarea);
    wrap.appendChild(status);
    return wrap;
  }

  /**
   * Build the "Default strategy for new conversations" picker row: a dropdown of every
   * registered strategy (in the registry's display order), preselecting the
   * configured default, or the built-in Default strategy when none is pinned.
   * Changing it persists immediately to session metadata; the pin is cleared
   * when the built-in Default is chosen. Each conversation can still switch strategy
   * afterwards — this only sets what a fresh conversation starts on.
   * @returns {HTMLElement} The settings row element.
   * @private
   */
  _buildDefaultStrategyRow() {
    const row = document.createElement('div');
    row.className = 'settings-group provider-field';

    const infoColumn = document.createElement('div');
    infoColumn.className = 'provider-info';
    const name = document.createElement('div');
    name.className = 'provider-name';
    name.textContent = t('Default strategy for new conversations');
    const desc = document.createElement('div');
    desc.className = 'provider-description';
    desc.textContent = t(
      'The strategy each new conversation starts on. You can still switch strategy per ' +
      'conversation afterwards.');
    infoColumn.appendChild(name);
    infoColumn.appendChild(desc);

    const controlColumn = document.createElement('div');
    controlColumn.className = 'provider-control';

    const select = document.createElement('select');
    select.className = 'settings-select field-input';
    select.id = 'default-strategy-select';

    // The built-in Default is the "no pin" choice, selected when nothing (or
    // 'default') is configured.
    fillStrategySelect(select, { selected: getDefaultStrategyId(getAppSession()) });

    select.addEventListener('change', () => {
      setDefaultStrategyId(getAppSession(), select.value);
    });

    controlColumn.appendChild(select);

    row.appendChild(infoColumn);
    row.appendChild(controlColumn);
    return row;
  }

  /**
   * Render the Context section: the automatic-compaction switch and how much of
   * the conversation a fold keeps verbatim. Both persist to credentials.json via
   * PUT /api/config; the server reads them live.
   */
  renderContextSettings() {
    const container = this.host.querySelector('#context-settings-form');
    if (!container) return;
    container.innerHTML = '';

    // Automatic compaction on/off. Checked = enabled; we persist the *disabled*
    // bool so the stored key is absent by default (default-on). The honest
    // second sentence discloses the "fully off" consequence to the person
    // deliberately flipping the switch.
    const { row: autoCompactRow, input: autoCompactInput } = buildToggleRow(
      t('Automatic compaction'),
      t('When a conversation nears the model\u2019s context limit, Juggler summarizes ' +
      'older turns to make room. Turn this off to keep full transcripts \u2014 long ' +
      'conversations may then hit the model\u2019s limit and error.'),
      !(/** @type {any} */ (this.config).autoCompactDisabled),
      async (on) => {
        const previous = autoCompactInput.checked;
        try {
          await settingsApi.setConfig('auto_compact_disabled', !on);
          /** @type {any} */ (this.config).autoCompactDisabled = !on;
        } catch (e) {
          console.error('[SettingsPanel] Failed to save automatic compaction setting:', e);
          autoCompactInput.checked = !previous;
        }
      },
    );
    container.appendChild(autoCompactRow);

    // How much of the conversation a fold keeps verbatim — automatic folds and
    // /compact alike (worker/compaction_tail.go owns the rule). Stored as a
    // whole percentage; blank is the worker's default.
    appendNumberField(container, {
      name: t('Keep recent conversation (%)'),
      description: t(
        'How much of the newest conversation compaction leaves word for word, as a ' +
        'percentage. The latest request is always kept, and a full conversation keeps ' +
        'at most half the context window. /compact all folds everything. ' +
        'Blank for the default (30), up to 60.'),
      inputId: 'compact-keep-recent-input',
      placeholder: '30',
      current: () => /** @type {any} */ (this.config).compactKeepRecentPercent || '',
      validate: (value) => (parseInt(value, 10) > 60 ? t('Must be 60 or less.') : ''),
      save: async (value) => {
        await settingsApi.setConfig('compact_keep_recent_percent', value);
        /** @type {any} */ (this.config).compactKeepRecentPercent = value;
        return value
          ? t('Saved. Compaction keeps the newest {value}%.', { value })
          : t('Saved. Using the default (30%).');
      },
      failureLog: 'keep-recent setting',
    });
  }

  /**
   * Render the conversation-tab rows: what a conversation's tab in the sidebar
   * is allowed to do to get noticed. Both are this machine's, like the alert
   * prefs on the Notifications tab, and both are on by default — a tab
   * announcing itself is the norm, and these opt out of it.
   */
  renderTabBehaviour() {
    const container = this.host.querySelector('#tab-behaviour-form');
    if (!container) return;
    container.innerHTML = '';
    const prefs = getAttentionPrefs();

    const highlight = buildToggleRow(
      t('Highlight conversations that need attention'),
      t('Flash and tint a conversation’s tab when it needs you while you’re elsewhere. With this off the tab stays plain, though its status circle still shows when it’s waiting, and the “Jump to conversation needing attention” shortcut still finds it.'),
      prefs.tabHighlight,
      (on) => setTabHighlightEnabled(on),
    );
    const reorder = buildToggleRow(
      t('Updated conversations move to the top'),
      t('Float a conversation’s tab up the list when you send to it, when it finishes, and when it needs your approval. Output arriving mid-turn leaves the order alone. With this off, tabs only move when you drag them.'),
      prefs.tabReorder,
      (on) => setTabReorderEnabled(on),
    );
    container.appendChild(highlight.row);
    container.appendChild(reorder.row);

    // Keep the rows in step with prefs changed elsewhere (another open settings
    // panel). The listener writes to the rows this render drew, so a render
    // replaces it.
    this.dispose();
    this._onAttentionPrefs = () => {
      const p = getAttentionPrefs();
      highlight.input.checked = p.tabHighlight;
      reorder.input.checked = p.tabReorder;
    };
    this.connect();
  }
}
