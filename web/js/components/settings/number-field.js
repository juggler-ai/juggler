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
 * The number settings of several tabs: a labelled text input that saves on
 * blur and on Enter, where blank always means "use the default". Shared by the
 * Conversations tab (how much compaction keeps), the Sub-agents tab (the token
 * limits) and the Connectivity tab (the stream idle timeout).
 * @module components/settings/number-field
 */

import * as settingsApi from '../../services/settings-api.js';
import { t } from '../../../sdk/lib/i18n.js';

/**
 * Append a settings section heading.
 * @param {Element} container - The form to append to.
 * @param {string} text - The heading, already translated.
 * @returns {HTMLElement} The heading.
 */
export function appendSectionHeading(container, text) {
  const heading = document.createElement('div');
  heading.className = 'settings-section-heading caps-label-lg';
  heading.textContent = text;
  container.appendChild(heading);
  return heading;
}

/**
 * Append one labelled number setting: heading, name, description, and a
 * text input that saves on blur and on Enter. Blank always means "use the
 * default", so every field built here can be cleared back to the shipped
 * behaviour without a separate control saying so.
 *
 * `current` is read rather than captured because a save writes the value back
 * onto the caller's config, and a re-render must show what was saved rather
 * than what was there when the field was built.
 * @param {Element} container
 * @param {object} opts
 * @param {string} [opts.heading] - Section heading above the field; omitted when the field joins one already there.
 * @param {string} opts.name - Short label for the value itself.
 * @param {string} opts.description - The explanatory line under the label.
 * @param {string} opts.inputId - DOM id for the input.
 * @param {string} opts.placeholder - Shown when the field is blank (the default).
 * @param {boolean} [opts.decimal] - Accept a decimal number rather than only a whole one.
 * @param {() => string} opts.current - The currently saved value, as displayed.
 * @param {(value: string) => string} [opts.validate] - Returns an error message for a non-blank value, or ''.
 * @param {(value: string) => Promise<string>} opts.save - Persists the value; resolves with the status line to show.
 * @param {string} opts.failureLog - What to call this setting in the console on failure.
 */
export function appendNumberField(container, opts) {
  if (opts.heading) appendSectionHeading(container, opts.heading);

  const fieldGroup = document.createElement('div');
  fieldGroup.className = 'settings-group provider-field';

  const infoColumn = document.createElement('div');
  infoColumn.className = 'provider-info';
  const nameLabel = document.createElement('div');
  nameLabel.className = 'provider-name';
  nameLabel.textContent = opts.name;
  infoColumn.appendChild(nameLabel);
  const description = document.createElement('div');
  description.className = 'provider-description';
  description.textContent = opts.description;
  infoColumn.appendChild(description);

  const controlColumn = document.createElement('div');
  controlColumn.className = 'provider-control';

  const row = document.createElement('div');
  const inputWrapper = document.createElement('div');
  inputWrapper.className = 'provider-input-wrapper field-input';

  const input = document.createElement('input');
  input.type = 'text';
  input.id = opts.inputId;
  // Non-secret persisted value: keep visible across close/reopen (see close()).
  input.className = 'settings-value-input';
  input.inputMode = opts.decimal ? 'decimal' : 'numeric';
  input.placeholder = opts.placeholder;
  input.autocomplete = 'off';
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocapitalize', 'off');
  input.spellcheck = false;
  input.value = opts.current();
  inputWrapper.appendChild(input);
  row.appendChild(inputWrapper);

  const status = document.createElement('div');
  status.className = 'key-source-hint';
  row.appendChild(status);

  const save = async () => {
    const value = input.value.trim();
    if (value === opts.current()) return;
    if (value !== '' && !(opts.decimal ? /^\d+(\.\d+)?$/ : /^\d+$/).test(value)) {
      status.textContent = opts.decimal ? t('Enter a number.') : t('Enter a whole number.');
      return;
    }
    const invalid = value === '' ? '' : (opts.validate?.(value) || '');
    if (invalid) {
      status.textContent = invalid;
      return;
    }
    status.textContent = t('Saving…');
    try {
      status.textContent = await opts.save(value);
    } catch (e) {
      console.error(`[SettingsPanel] Failed to save ${opts.failureLog}:`, e);
      status.textContent = t('Failed to save.');
    }
  };

  input.addEventListener('blur', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      save();
      input.blur();
    }
  });

  controlColumn.appendChild(row);
  fieldGroup.appendChild(infoColumn);
  fieldGroup.appendChild(controlColumn);
  container.appendChild(fieldGroup);
}

/**
 * Append a token limit shown in millions (decimals allowed) and stored in
 * tokens under a raw config key, where blank means the server's default and 0
 * means no limit.
 * @param {Element} container
 * @param {any} config - The loaded /api/config object; a save writes the new value back onto it.
 * @param {object} opts
 * @param {string} opts.name - Short label for the value.
 * @param {string} opts.description - The explanatory line under the label.
 * @param {string} opts.inputId - DOM id for the input.
 * @param {number} opts.defaultMillions - The server default, shown as the placeholder.
 * @param {string} opts.configKey - Where loadConfig() puts the stored token string.
 * @param {string} opts.requestKey - The PUT /api/config key.
 * @param {(value: string) => string} opts.savedText - Status line for a saved non-blank value ('0' = off).
 * @param {() => string} opts.defaultText - Status line for a cleared field.
 * @param {string} opts.failureLog - What to call this setting in the console on failure.
 */
export function appendMillionTokensField(container, config, opts) {
  appendNumberField(container, {
    name: opts.name,
    description: opts.description,
    inputId: opts.inputId,
    placeholder: String(opts.defaultMillions),
    decimal: true,
    current: () => {
      const tokens = parseInt(config[opts.configKey], 10);
      return Number.isFinite(tokens) ? String(Number((tokens / 1_000_000).toFixed(3))) : '';
    },
    validate: (value) => (Number(value) > 0 && Math.round(Number(value) * 1_000_000) < 1000
      ? t('Must be 0 or at least 0.001.') : ''),
    save: async (value) => {
      const tokens = value === '' ? '' : String(Math.round(Number(value) * 1_000_000));
      await settingsApi.setConfig(opts.requestKey, tokens);
      config[opts.configKey] = tokens;
      if (value === '') return opts.defaultText();
      return opts.savedText(tokens === '0' ? '0' : String(Number(value)));
    },
    failureLog: opts.failureLog,
  });
}
