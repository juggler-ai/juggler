//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * A workspace's settings, as a section of its panel (`workspace-panel.js`):
 * what a new conversation started in it begins with. Each field can be left
 * to the project's default (or the user's, where the project has none), and
 * is stored only when it says something of its own.
 *
 * The settings are read once, when a conversation is created there
 * (`model/conversation-seeder.js`, and the server's model seed), so the
 * section says that changing them changes nothing for the conversations
 * already in it. The permissions the workspace grants are not here: they are
 * given and taken away where every other permission is, in the permission
 * popup, as the workspace's scope.
 *
 * Every field saves as soon as it changes, as the app's other settings do —
 * the custom prompt text when it is left or on ⌘/Ctrl+Enter. The panel is a
 * column, not a dialog: nothing marks the moment somebody is done with it, and
 * a Save button would be left unpressed by everyone who clicked a tab instead.
 * Each write carries the whole set, because the server replaces it whole.
 *
 * The section is one long-lived element per workspace, kept by the panel
 * across its redraws, and brought up to date in place by {@link sync}: the
 * table changes under it on every write and on every other window's, and a
 * rebuilt field would take the words out from under somebody typing them.
 * @module components/workspace-settings-section
 */

import { showNotice } from './modal-dialog.js';
import { presentPopup } from '../utils/popup-surface.js';
import { closePopupById } from '../utils/popup-manager.js';
import { buildModelConfig } from '../model/model-config.js';
import providersCache from '../services/providers-cache.js';
import { getAvailableSkills } from '../services/skills.js';
import { ensureUserPresetsLoaded } from '../services/system-prompt-presets.js';
import { systemPromptRegistry } from '../../sdk/lib/system-prompt-registry.js';
import { errorText } from '../../sdk/lib/error-utils.js';
import { t, translator } from '../../sdk/lib/i18n.js';
import { renderSkillMenuItem } from './skill-mention-provider.js';
import { fillStrategySelect } from './settings/strategy-options.js';
import './model-picker/model-chip.js';
import './model-picker/model-picker.js';

const MODEL_PICKER_POPUP_ID = 'workspace-settings-model-picker';

/** The prompt select's value for text of the workspace's own. */
const CUSTOM_PROMPT = '__custom__';

/**
 * @typedef {object} WorkspaceSettingsSection
 * @property {HTMLElement} element - The section, to put in the panel
 * @property {() => void} sync - Bring every field nobody is editing up to date with the table
 * @property {() => void} focusFirst - Scroll to the section and focus its first field
 * @property {() => void} dispose - Close what it has open; it saves nothing more
 */

/**
 * Build a workspace's settings section.
 * @param {any} session - The session the workspace belongs to
 * @param {string} workspaceId - The workspace
 * @returns {WorkspaceSettingsSection} The section
 */
export function createWorkspaceSettingsSection(session, workspaceId) {
  /** @returns {import('../model/session.js').WorkspaceDefaults} What the table holds now */
  const stored = () => session.workspaceSettings?.(workspaceId)?.defaults ?? {};
  let disposed = false;

  const section = document.createElement('div');
  section.className = 'workspace-panel-section workspace-panel-settings';
  const title = document.createElement('h3');
  title.className = 'workspace-panel-settings-title';
  title.textContent = t('Settings for new conversations');
  const note = document.createElement('p');
  note.className = 'workspace-panel-settings-note';
  note.textContent = t('New conversations started here begin with these settings. Conversations already here keep their own.');
  const form = document.createElement('div');
  form.className = 'workspace-panel-settings-form';
  section.append(title, note, form);

  // ── Saving ────────────────────────────────────────────────────────────────
  /** @type {Promise<void>|null} */
  let inFlight = null;
  let again = false;
  /**
   * Write the fields as they stand. One write at a time, and what waits behind
   * it is composed when it goes, so the last change is the one that lands.
   */
  const save = () => {
    if (disposed) return;
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = (async () => {
      try {
        const defaults = compose();
        await session.setWorkspaceSettings(workspaceId, { defaults: Object.keys(defaults).length ? defaults : null });
      } catch (err) {
        // The session has read the table again; the fields follow it.
        showNotice(t('Couldn\'t save the settings: {error}', { error: errorText(err) }));
      } finally {
        inFlight = null;
        if (again) {
          again = false;
          save();
        }
      }
    })();
  };

  // ── Model ─────────────────────────────────────────────────────────────────
  /** @type {any} */
  let model = null;
  let modelShown = false;
  const chatProviders = () => providersCache.get().filter((p) => !p.decisionOnly);
  const chip = /** @type {any} */ (document.createElement('model-chip'));
  const drawChip = () => chip.update({
    providers: providersCache.get(),
    placeholder: t('Use the default model'),
    buttonTitle: t('Model'),
    config: model ? buildModelConfig(model.provider, model.model, model.thinking, model.serviceTier) : null,
  });
  /** @param {any} ref - A stored model, or nothing */
  const showModel = (ref) => {
    model = ref?.provider && ref?.model ? { ...ref } : null;
    drawChip();
  };
  /** @param {any} config - The chosen config, or null for none */
  const setModel = (config) => {
    model = config?.provider && config?.model
      ? { provider: config.provider, model: config.model, ...(config.thinking ? { thinking: config.thinking } : {}), ...(config.serviceTier ? { serviceTier: config.serviceTier } : {}) }
      : null;
    drawChip();
    save();
  };
  chip.addEventListener('chip-toggle', () => openModelPicker(chip, model, chatProviders(), setModel));
  chip.addEventListener('mini-requested', () => closePopupById(MODEL_PICKER_POPUP_ID));
  chip.addEventListener('change', (/** @type {Event} */ e) => setModel(/** @type {CustomEvent} */ (e).detail));
  form.appendChild(row(t('Model'), chip));

  // ── Strategy ──────────────────────────────────────────────────────────────
  const strategy = document.createElement('select');
  strategy.className = 'settings-select field-input';
  strategy.dataset.field = 'strategy';
  /** @param {string} id - The chosen strategy, '' for the project's */
  const showStrategy = (id) => {
    strategy.replaceChildren();
    fillStrategySelect(strategy, { selected: id, inheritLabel: t('Use the project\'s default') });
  };
  strategy.addEventListener('change', save);
  form.appendChild(row(t('Strategy'), strategy));

  // ── System prompt ─────────────────────────────────────────────────────────
  const prompt = document.createElement('select');
  prompt.className = 'settings-select field-input';
  prompt.dataset.field = 'prompt';
  const promptText = document.createElement('textarea');
  promptText.className = 'field-input workspace-panel-settings-prompt-text';
  promptText.dataset.field = 'prompt-text';
  promptText.rows = 5;
  promptText.placeholder = t('The system prompt new conversations here start with');
  promptText.setAttribute('aria-label', t('System prompt'));
  // Custom text that has been typed and not yet saved: the pair is somebody's
  // until they leave it, whatever the table says meanwhile.
  let promptDirty = false;
  /** @param {{presetId?: string, text?: string}|undefined} stored - The stored prompt */
  const showPrompt = (stored) => {
    const chosen = stored?.presetId || (stored?.text ? CUSTOM_PROMPT : '');
    prompt.replaceChildren();
    prompt.append(option('', t('Use the default prompt'), chosen === ''));
    let found = chosen === '' || chosen === CUSTOM_PROMPT;
    for (const preset of systemPromptRegistry.getAllPresets()) {
      // A user preset's name is data; an extension's is translated in its catalogue.
      const name = preset.extensionId ? translator(preset.extensionId)(preset.name) : preset.name;
      prompt.append(option(preset.id, name, preset.id === chosen));
      if (preset.id === chosen) found = true;
    }
    if (!found) prompt.append(option(chosen, t('{id} — unavailable', { id: chosen }), true));
    prompt.append(option(CUSTOM_PROMPT, t('Custom text'), chosen === CUSTOM_PROMPT));
    promptText.value = stored?.text ?? '';
    promptText.hidden = prompt.value !== CUSTOM_PROMPT;
  };
  const promptField = document.createElement('div');
  promptField.className = 'workspace-panel-settings-stack';
  promptField.append(prompt, promptText);
  const promptBusy = () => promptDirty || promptField.contains(document.activeElement);
  prompt.addEventListener('change', () => {
    promptText.hidden = prompt.value !== CUSTOM_PROMPT;
    if (prompt.value === CUSTOM_PROMPT && !promptText.value.trim()) {
      // Nothing to save until there is text: an empty custom prompt is the default.
      promptDirty = true;
      promptText.focus();
      return;
    }
    promptDirty = false;
    save();
    if (!promptText.hidden) promptText.focus();
  });
  promptText.addEventListener('input', () => { promptDirty = true; });
  const savePromptText = () => {
    if (!promptDirty) return;
    promptDirty = false;
    save();
  };
  promptText.addEventListener('blur', savePromptText);
  promptText.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      savePromptText();
    }
  });
  form.appendChild(row(t('System prompt'), promptField));

  // ── File edits ────────────────────────────────────────────────────────────
  const edits = document.createElement('select');
  edits.className = 'settings-select field-input';
  edits.dataset.field = 'file-edits';
  edits.append(
    option('', t('Use the project\'s setting'), true),
    option('on', t('Allowed'), false),
    option('off', t('Ask first'), false),
  );
  /** @param {boolean|undefined} on - The stored setting */
  const showEdits = (on) => { edits.value = on === true ? 'on' : on === false ? 'off' : ''; };
  edits.addEventListener('change', save);
  form.appendChild(row(t('File edits'), edits));

  // ── Start skills ──────────────────────────────────────────────────────────
  /** @type {Set<string>} */
  let chosenSkills = new Set();
  /** @type {import('../services/skills.js').SkillMeta[]} */
  let available = [];
  const skills = document.createElement('ul');
  skills.className = 'workspace-panel-settings-skills';
  skills.setAttribute('aria-label', t('Start skills'));
  const skillsHint = document.createElement('div');
  skillsHint.className = 'workspace-panel-settings-hint';
  skillsHint.textContent = t('Loaded with the first message of each new conversation.');
  const skillsField = document.createElement('div');
  skillsField.className = 'workspace-panel-settings-stack';
  skillsField.append(skills, skillsHint);
  form.appendChild(row(t('Start skills'), skillsField));
  const drawSkills = () => {
    skills.replaceChildren();
    const names = new Set(available.map((s) => s.name));
    // A start skill no longer installed stays listed, so it can be unticked.
    const rows = [...available, ...[...chosenSkills].filter((n) => !names.has(n)).map((name) => ({ name, description: t('{id} — unavailable', { id: name }) }))];
    if (!rows.length) {
      const empty = document.createElement('li');
      empty.className = 'workspace-panel-settings-hint';
      empty.textContent = t('No skills installed.');
      skills.appendChild(empty);
      return;
    }
    for (const skill of rows) skills.appendChild(skillRow(/** @type {any} */ (skill), chosenSkills, save));
  };
  /** @param {string[]|undefined} names - The stored start skills */
  const showSkills = (names) => {
    const next = new Set(names ?? []);
    const same = next.size === chosenSkills.size && [...next].every((n) => chosenSkills.has(n));
    chosenSkills = next;
    if (!same || !skills.children.length) drawSkills();
  };

  /**
   * The fields as they stand, as the defaults to store: only what says
   * something of its own.
   * @returns {import('../model/session.js').WorkspaceDefaults} The defaults
   */
  function compose() {
    const customText = prompt.value === CUSTOM_PROMPT ? promptText.value.trim() : '';
    const presetId = prompt.value && prompt.value !== CUSTOM_PROMPT ? prompt.value : '';
    return {
      ...(model ? { model } : {}),
      ...(strategy.value ? { strategyId: strategy.value } : {}),
      ...(presetId ? { systemPrompt: { presetId } } : customText ? { systemPrompt: { text: customText } } : {}),
      ...(edits.value ? { fileEditing: edits.value === 'on' } : {}),
      ...(chosenSkills.size ? { startSkills: [...chosenSkills] } : {}),
    };
  }

  /**
   * Bring every field up to date with the table, except one somebody is in
   * the middle of: the focused one, the custom text not yet saved, a model
   * picker that is open. A field already saying what is stored is left alone,
   * so the panel's frequent redraws replace nothing under a pointer.
   */
  const sync = () => {
    if (disposed) return;
    const d = stored();
    const active = document.activeElement;
    if (!chip.expanded) {
      const want = d.model?.provider && d.model?.model ? d.model : null;
      /**
       * @param {any} m - A model ref, or null
       * @returns {string} What it names
       */
      const key = (m) => (m ? [m.provider, m.model, m.thinking ?? '', m.serviceTier ?? ''].join('\n') : '');
      if (!modelShown || key(model) !== key(want)) {
        modelShown = true;
        showModel(want);
      }
    }
    if (active !== strategy && (strategy.value !== (d.strategyId ?? '') || !strategy.options.length)) showStrategy(d.strategyId ?? '');
    if (!promptBusy()) {
      const want = d.systemPrompt?.presetId || (d.systemPrompt?.text ? CUSTOM_PROMPT : '');
      if (prompt.value !== want || promptText.value !== (d.systemPrompt?.text ?? '') || !prompt.options.length) showPrompt(d.systemPrompt);
    }
    if (active !== edits) showEdits(d.fileEditing);
    if (!skills.contains(active)) showSkills(d.startSkills);
  };
  sync();

  // User presets and the installed skills arrive from the server.
  ensureUserPresetsLoaded().then(() => { if (!disposed && !promptBusy()) showPrompt(stored().systemPrompt); }).catch(() => {});
  getAvailableSkills().then((list) => {
    if (disposed) return;
    available = list;
    drawSkills();
  }).catch(() => {});

  return {
    element: section,
    sync,
    focusFirst: () => {
      section.scrollIntoView({ block: 'nearest' });
      (chip.button ?? strategy).focus();
    },
    dispose: () => {
      disposed = true;
      closePopupById(MODEL_PICKER_POPUP_ID);
    },
  };
}

/**
 * A labelled row of the form.
 * @param {string} label - What the field is
 * @param {HTMLElement} control - The field
 * @returns {HTMLElement} The row
 */
function row(label, control) {
  // A div rather than a label: the skills row holds labels of its own, and a
  // label round the model chip would open the picker on a click of its name.
  const el = document.createElement('div');
  el.className = 'workspace-panel-settings-row';
  const name = document.createElement('span');
  name.className = 'workspace-panel-settings-label';
  name.textContent = label;
  const field = control.matches('select, textarea') ? control : control.querySelector('select');
  if (field && !field.hasAttribute('aria-label')) field.setAttribute('aria-label', label);
  el.append(name, control);
  return el;
}

/**
 * @param {string} value - The option's value
 * @param {string} text - What it says
 * @param {boolean} selected - Whether it is the one chosen
 * @returns {HTMLOptionElement} The option
 */
function option(value, text, selected) {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = text;
  opt.selected = selected;
  return opt;
}

/**
 * One skill, ticked when it is a start skill: the `$` menu's own row, with a
 * checkbox in front.
 * @param {import('../services/skills.js').SkillMeta} skill - The skill
 * @param {Set<string>} chosen - The start skills, updated as it is ticked
 * @param {() => void} onChange - Called after each tick
 * @returns {HTMLLIElement} The row
 */
function skillRow(skill, chosen, onChange) {
  const li = renderSkillMenuItem(skill);
  const label = document.createElement('label');
  label.className = 'workspace-panel-settings-skill';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.dataset.skill = skill.name;
  box.checked = chosen.has(skill.name);
  box.addEventListener('change', () => {
    if (box.checked) chosen.add(skill.name);
    else chosen.delete(skill.name);
    onChange();
  });
  label.append(box, ...li.childNodes);
  li.append(label);
  return li;
}

/**
 * Open the model picker against the section's chip.
 * @param {any} chip - The `<model-chip>` it anchors to
 * @param {any} value - The model chosen now, or null
 * @param {any[]} providers - The providers to offer
 * @param {(config: any) => void} onPick - Takes the chosen config, null for none
 */
function openModelPicker(chip, value, providers, onPick) {
  if (closePopupById(MODEL_PICKER_POPUP_ID)) return;
  const picker = /** @type {any} */ (document.createElement('model-picker'));
  picker.providers = providers;
  picker.value = value ? buildModelConfig(value.provider, value.model, value.thinking, value.serviceTier) : null;
  picker.noneLabel = t('Use the default model');
  /** @type {(() => void)|null} */
  let release = null;
  const close = () => {
    chip.expanded = false;
    release?.();
    release = null;
  };
  picker.addEventListener('change', (/** @type {Event} */ e) => {
    close();
    onPick(/** @type {CustomEvent} */ (e).detail);
  });
  picker.addEventListener('close', close);
  release = presentPopup({
    surface: picker,
    anchor: chip.button || chip,
    id: MODEL_PICKER_POPUP_ID,
    onClose: close,
    insideSelectors: ['model-chip', '.model-picker'],
  });
  chip.expanded = true;
}
