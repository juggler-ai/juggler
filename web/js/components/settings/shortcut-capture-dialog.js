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

import keyShortcutManager, { isMac, bindingFromEvent, bindingsOverlap } from '../../services/key-shortcut-manager.js';
import { setShortcut, setShortcuts, holdAppKeys } from '../../services/shortcut-store.js';
import { showFormDialog } from '../modal-dialog.js';
import { t, formatList } from '../../../sdk/lib/i18n.js';

/** @typedef {import('../../services/key-shortcut-manager.js').KeyBinding} KeyBinding */
/** @typedef {import('../../services/key-shortcut-manager.js').BindingVerdict} BindingVerdict */

/**
 * The key pressed in the dialog and what the table made of it.
 * @typedef {object} PendingKey
 * @property {KeyBinding} binding - The key.
 * @property {BindingVerdict} verdict - Whether it may be used, and who has it.
 * @property {string[]} fixed - Commands that have it and cannot give it up.
 */

/**
 * The dialog that records a new key for one command, opened from its row in
 * Settings › Keyboard shortcuts. It shows the command's keys until a chord is
 * pressed, then that chord and what stands in its way: a refusal, the
 * commands it would be taken from (Save becomes Replace), or a browser that
 * keeps it. Save puts it in force; Remove and Reset act at once.
 *
 * Every key pressed while it is open is the dialog's, taken on `window` ahead
 * of every other handler, so a chord that means something elsewhere is
 * recorded instead of run. Escape on its own cancels, here rather than through
 * popup-manager, whose Escape would close the Settings panel beneath too.
 * Tab moves between the buttons, and Enter presses the focused one, or saves a
 * chord that may be saved. In a desktop window the app lets go of its own keys
 * while the dialog is open ({@link holdAppKeys}), so ⌘1 can be recorded too.
 * @param {string} id - The command.
 * @returns {{done: Promise<void>, close: () => void}} `done` settles when the
 *   dialog closes, however it closed; `close` cancels it.
 */
export function openShortcutCaptureDialog(id) {
  const mac = isMac();
  const content = document.createElement('div');
  content.className = 'shortcut-capture';

  const box = document.createElement('button');
  box.type = 'button';
  box.className = 'shortcut-capture-box';
  const keysEl = document.createElement('div');
  keysEl.className = 'shortcut-capture-keys';
  const promptEl = document.createElement('div');
  promptEl.className = 'shortcut-capture-prompt';
  promptEl.textContent = t('Press the keys you want. Escape cancels.');
  box.append(keysEl, promptEl);
  box.setAttribute('aria-label', promptEl.textContent);

  const notice = document.createElement('div');
  notice.className = 'shortcut-capture-notice';
  notice.setAttribute('role', 'status');

  const extras = document.createElement('div');
  extras.className = 'shortcut-capture-extras';
  content.append(box, notice);

  /** @type {PendingKey|null} */
  let pending = null;

  /**
   * Show keys in the box: the command's own until a chord is pressed.
   * @param {string[]} combos - The keys, formatted.
   * @param {boolean} current - True for the command's keys as they stand.
   */
  const drawKeys = (combos, current) => {
    keysEl.classList.toggle('is-current', current);
    if (combos.length === 0) {
      const none = document.createElement('span');
      none.className = 'shortcut-none';
      none.textContent = t('Not set');
      keysEl.replaceChildren(none);
      return;
    }
    keysEl.replaceChildren(...combos.map((combo) => {
      const key = document.createElement('kbd');
      key.className = 'shortcut-keycap';
      key.textContent = combo;
      return key;
    }));
  };
  drawKeys(keyShortcutManager.formatBindings(id), true);

  /**
   * @param {string} text
   * @param {string} cls - A class for the button.
   * @param {() => void} act
   * @returns {HTMLButtonElement} The button.
   */
  const extra = (text, cls, act) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn btn-sm btn-secondary ${cls}`;
    button.textContent = text;
    button.addEventListener('click', () => {
      act();
      dialog.close();
    });
    return button;
  };
  if (keyShortcutManager.getBindings(id).length > 0) {
    extras.appendChild(extra(t('Remove shortcut'), 'shortcut-capture-remove', () => { void setShortcut(id, []); }));
  }
  if (keyShortcutManager.isCustomised(id)) {
    const shipped = keyShortcutManager.defaultBindings(id).map((b) => keyShortcutManager.formatKeyBinding(b));
    const text = shipped.length > 0
      ? t('Reset to {keys}', { keys: formatList(shipped, { type: 'disjunction' }) })
      : t('Reset to no shortcut');
    extras.appendChild(extra(text, 'shortcut-capture-reset', () => { void setShortcut(id, null); }));
  }
  if (extras.childElementCount > 0) content.appendChild(extras);

  const dialog = showFormDialog({
    title: keyShortcutManager.labelText(id),
    content,
    confirmText: t('Save'),
    className: 'shortcut-capture-dialog',
    confirmClass: 'shortcut-capture-save',
    cancelClass: 'shortcut-capture-cancel',
    onConfirm: () => {
      if (!savable(pending)) return false;
      const { binding, verdict } = /** @type {PendingKey} */ (pending);
      /** @type {Record<string, KeyBinding[]|null>} */
      const changes = {};
      for (const other of verdict.conflicts) {
        changes[other] = keyShortcutManager.getBindings(other).filter((b) => !bindingsOverlap(b, binding, mac));
      }
      changes[id] = [binding];
      void setShortcuts(changes);
      return true;
    },
  });

  /** @returns {HTMLButtonElement|null} The dialog's Save button. */
  const saveButton = () => /** @type {HTMLButtonElement|null} */ (
    content.closest('modal-dialog')?.querySelector('button.shortcut-capture-save') ?? null);

  /** Save only a chord that may be saved, and call it Replace when it takes one. */
  const syncSave = () => {
    const save = saveButton();
    if (!save) return;
    save.disabled = !savable(pending);
    dialog.setConfirm({ text: pending && pending.verdict.conflicts.length > 0 ? t('Replace') : t('Save') });
  };
  syncSave();

  /** @param {KeyBinding} binding - The chord pressed. */
  const offer = (binding) => {
    const verdict = keyShortcutManager.validateBinding(id, binding);
    const fixed = verdict.conflicts.filter((other) => keyShortcutManager.all().find((d) => d.id === other)?.fixed);
    pending = { binding, verdict, fixed };
    const key = keyShortcutManager.formatKeyBinding(binding);
    drawKeys([key], false);
    const names = (/** @type {string[]} */ ids) => formatList(ids.map((other) => keyShortcutManager.labelText(other)),
      { type: 'conjunction' });
    notice.className = 'shortcut-capture-notice';
    if (verdict.refusal) {
      notice.classList.add('is-refused');
      notice.textContent = refusalText(verdict.refusal, key);
    } else if (fixed.length > 0) {
      notice.classList.add('is-refused');
      notice.textContent = t('{key} belongs to {commands}, whose shortcut cannot be changed.', { key, commands: names(fixed) });
    } else if (verdict.conflicts.length > 0) {
      notice.classList.add('is-conflict');
      notice.textContent = t('{key} is used by {commands}. Replace takes it from there.', { key, commands: names(verdict.conflicts) });
    } else if (verdict.browserClaimed) {
      notice.classList.add('is-warning');
      notice.textContent = t('Most browsers keep {key} for themselves, so in a browser tab it may never reach Juggler.', { key });
    } else {
      notice.textContent = '';
    }
    syncSave();
  };

  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    // Closed, and its promise not yet settled: the keys are no longer its.
    if (!content.isConnected) {
      stopListening();
      return;
    }
    const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    // Moving between the buttons, and pressing one, stay the keyboard's own.
    if (plain && (e.key === 'Tab' || e.key === ' ')) return;
    if (plain && e.key === 'Enter') {
      if (!savable(pending)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type === 'keydown') saveButton()?.click();
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type !== 'keydown' || e.repeat) return;
    if (plain && e.key === 'Escape') {
      dialog.close();
      return;
    }
    const binding = bindingFromEvent(e);
    if (binding) offer(binding);
  };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  const release = holdAppKeys();
  /** Give the keys back, to the page and to the app. Idempotent. */
  function stopListening() {
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('keyup', onKey, true);
    release();
  }
  const done = dialog.done.then(() => {}, () => {}).finally(stopListening);
  return {
    done,
    close: () => {
      dialog.close();
      stopListening();
    },
  };
}

/**
 * @param {PendingKey|null} pending
 * @returns {boolean} True when a chord was pressed that may be saved.
 */
function savable(pending) {
  return !!pending && !pending.verdict.refusal && pending.fixed.length === 0;
}

/**
 * Why a key cannot be used, in a sentence.
 * @param {import('../../services/key-shortcut-manager.js').BindingRefusal} refusal
 * @param {string} key - The key, formatted.
 * @returns {string} The sentence.
 */
function refusalText(refusal, key) {
  switch (refusal) {
    case 'os-reserved':
      return t('{key} belongs to the operating system, so Juggler never sees it.', { key });
    case 'bare-key':
      return t('{key} is for typing. Hold a modifier key with it, such as {mod}.', {
        key, mod: isMac() ? '⌘' : 'Ctrl',
      });
    case 'needs-held-modifier':
      return t('This command opens a list you pick from while holding a modifier key, so its shortcut needs one.');
    case 'shift-reverses':
      return t('This shortcut with Shift added goes backwards, so it cannot use Shift itself.');
    default:
      return t('{key} cannot be used.', { key });
  }
}
