//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The Keyboard shortcuts tab as an editor: a command's keys open a dialog
 * that records a new one, refuses one, takes one from another command, or
 * resets or removes the command's keys; and the window that may only look.
 * Everything is driven through the buttons and a keydown on the page, as a
 * user would; the store runs on a stand-in for the desktop app (a lane has no
 * real one), so what reaches the app is recorded too. Every case puts the
 * shortcut table, the transport and the cache back as it found them, and the
 * tab's teardown closes a dialog left open.
 * @module unit-tests/shortcuts-tab-test
 */

import { assert, nextTask } from '../utilities/test-helpers.js';
import keyShortcutManager, { isMac } from '../../js/services/key-shortcut-manager.js';
import { SHORTCUTS_PREF, __setShortcutTransportForTests } from '../../js/services/shortcut-store.js';
import { getDevicePref, setDevicePref } from '../../js/services/prefs.js';
import { ShortcutsTab } from '../../js/components/settings/shortcuts-tab.js';
import { fetchJson } from '../../js/services/http.js';
import { apiUrl } from '../../js/utils/api-url.js';
import {
  setLocale, registerCatalog, unregisterCatalog, isPseudoLocalized, PSEUDO_LOCALE, t,
} from '../../sdk/lib/i18n.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * @param {object} _ctx - Test context (unused).
 * @returns {Promise<TestResult>} Aggregated results.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  const mac = isMac();

  /** @type {Array<{action: string, body: any}>} */
  let calls = [];

  /**
   * A keydown on the page, with the platform's command modifier when asked.
   * @param {string} key
   * @param {{mod?: boolean, shift?: boolean, alt?: boolean}} [mods]
   */
  const press = (key, { mod = false, shift = false, alt = false } = {}) => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true, shiftKey: shift, altKey: alt,
      metaKey: mac && mod, ctrlKey: !mac && mod,
    }));
  };

  /**
   * Run a case against a freshly drawn tab, restoring everything it could change.
   * @param {string} label
   * @param {(tab: ShortcutsTab, host: HTMLElement) => (void|Promise<void>)} fn
   */
  const run = async (label, fn) => {
    const savedOverrides = keyShortcutManager.overrides();
    const savedDevice = getDevicePref(SHORTCUTS_PREF, null);
    const savedRemote = document.documentElement.dataset.remoteViewer;
    keyShortcutManager.replaceOverrides({});
    calls = [];
    __setShortcutTransportForTests({
      keptByApp: () => true,
      post: async (action, body) => { calls.push({ action, body }); return null; },
    });
    const host = document.createElement('div');
    const form = document.createElement('div');
    form.id = 'shortcuts-form';
    host.appendChild(form);
    document.body.appendChild(host);
    const tab = new ShortcutsTab(host);
    try {
      tab.render();
      tab.connect();
      await fn(tab, host);
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      tab.dispose();
      host.remove();
      __setShortcutTransportForTests();
      keyShortcutManager.replaceOverrides(savedOverrides);
      setDevicePref(SHORTCUTS_PREF, savedDevice);
      if (savedRemote === undefined) delete document.documentElement.dataset.remoteViewer;
      else document.documentElement.dataset.remoteViewer = savedRemote;
    }
  };

  /**
   * @param {HTMLElement} host
   * @param {string} id
   * @returns {HTMLElement} The command's row.
   */
  const rowOf = (host, id) => {
    const row = host.querySelector(`.shortcut-row[data-shortcut-id="${id}"]`);
    assert(row instanceof HTMLElement, `the ${id} row is listed`);
    return /** @type {HTMLElement} */ (row);
  };

  /**
   * @param {ParentNode} scope
   * @param {string} cls
   */
  const click = (scope, cls) => {
    const button = scope.querySelector(`button.${cls}`);
    assert(button instanceof HTMLElement, `there is a ${cls} button`);
    /** @type {HTMLElement} */ (button).click();
  };

  /**
   * @param {HTMLElement} row
   * @returns {string[]} The keys the row shows.
   */
  const keysOf = (row) => [...row.querySelectorAll('kbd.shortcut-keycap')].map((k) => k.textContent || '');

  /** @returns {HTMLElement|null} The open capture dialog, if any. */
  const openDialog = () => /** @type {HTMLElement|null} */ (
    [...document.querySelectorAll('modal-dialog.shortcut-capture-dialog')].find((d) => d.isConnected && d.classList.contains('is-open')) ?? null);

  /**
   * Open the capture dialog from a command's row.
   * @param {HTMLElement} host
   * @param {string} id
   * @returns {HTMLElement} The dialog.
   */
  const capture = (host, id) => {
    click(rowOf(host, id), 'shortcut-keys');
    const dialog = openDialog();
    assert(!!dialog, `clicking the ${id} keys opens the capture dialog`);
    return /** @type {HTMLElement} */ (dialog);
  };

  /**
   * @param {HTMLElement} dialog
   * @returns {HTMLButtonElement} Its Save button.
   */
  const saveOf = (dialog) => {
    const save = dialog.querySelector('button.shortcut-capture-save');
    assert(!!save, 'the dialog has a Save button');
    return /** @type {HTMLButtonElement} */ (save);
  };

  await run('a key pressed in the dialog is saved and drawn, with the app\u2019s keys held meanwhile', async (_tab, host) => {
    const button = rowOf(host, 'undo').querySelector('button.shortcut-keys');
    const dialog = capture(host, 'undo');
    const hold = calls.find((c) => c.action === 'native-shortcuts');
    assert(hold?.body?.table?.['switch-window-1']?.length === 0,
      `the app is asked to let go of its own keys while the dialog is open: ${JSON.stringify(calls)}`);
    assert(saveOf(dialog).disabled, 'nothing to save before a key is pressed');
    press('y', { mod: true });
    const binding = { mod: true, shift: false, key: 'y' };
    assert(!keyShortcutManager.isCustomised('undo'), 'a pressed key is not in force until saved');
    assert(!saveOf(dialog).disabled, 'a usable key may be saved');
    saveOf(dialog).click();
    await nextTask();
    assert(keyShortcutManager.getBindings('undo')[0]?.key === 'y' && keyShortcutManager.isCustomised('undo'),
      `the key is in force: ${JSON.stringify(keyShortcutManager.getBindings('undo'))}`);
    assert(!openDialog(), 'the dialog has closed');
    const row = rowOf(host, 'undo');
    assert(JSON.stringify(keysOf(row)) === JSON.stringify([keyShortcutManager.formatKeyBinding(binding)]),
      `the row shows the new key: ${JSON.stringify(keysOf(row))}`);
    assert(!!row.querySelector('.shortcut-custom-mark'), 'a changed command is marked');
    assert(!!button?.isConnected, 'the row\u2019s button is redrawn in place, so focus can go back to it');
    assert(calls.some((c) => c.action === 'save-shortcuts' && c.body?.overrides?.[mac ? 'mac' : 'other']?.undo),
      'the change is saved');
    assert(calls.filter((c) => c.action === 'native-shortcuts').length >= 2, 'the app is given its keys back');
  });

  await run('Escape closes the dialog, changes nothing and leaves Settings alone', async (_tab, host) => {
    capture(host, 'undo');
    let reached = false;
    const spy = () => { reached = true; };
    document.addEventListener('keydown', spy);
    try {
      press('Escape');
    } finally {
      document.removeEventListener('keydown', spy);
    }
    await nextTask();
    assert(!openDialog(), 'the dialog has closed');
    assert(!reached, 'the Escape went no further, so nothing beneath closes');
    assert(!keyShortcutManager.isCustomised('undo'), 'undo keeps its shipped key');
    assert(!calls.some((c) => c.action === 'save-shortcuts'), 'nothing is saved');
  });

  await run('a typing key is refused, and says why', (_tab, host) => {
    const dialog = capture(host, 'undo');
    press('q');
    assert(!!dialog.querySelector('.shortcut-capture-notice.is-refused'), 'the dialog says the key was refused');
    assert(saveOf(dialog).disabled, 'and it cannot be saved');
  });

  await run('a key another command has is saved by Replace, which moves it as one save', async (_tab, host) => {
    const dialog = capture(host, 'undo');
    press('z', { mod: true, shift: true });
    const notice = dialog.querySelector('.shortcut-capture-notice.is-conflict');
    assert(!!notice && (notice.textContent || '').includes(keyShortcutManager.labelText('redo')),
      `the dialog names the command that has it: ${notice?.textContent}`);
    assert(saveOf(dialog).textContent === t('Replace'), `Save says Replace: ${saveOf(dialog).textContent}`);
    await nextTask();
    const saves = calls.filter((c) => c.action === 'save-shortcuts').length;
    saveOf(dialog).click();
    await nextTask();
    assert(keyShortcutManager.getBindings('undo')[0]?.shift === true, 'undo has the key');
    assert(keyShortcutManager.isCustomised('redo') && keyShortcutManager.getBindings('redo').length === 0,
      'redo has given it up');
    assert(keysOf(rowOf(host, 'redo')).length === 0 && !!rowOf(host, 'redo').querySelector('.shortcut-none'),
      'the redo row shows it has no key');
    await nextTask();
    assert(calls.filter((c) => c.action === 'save-shortcuts').length === saves + 1, 'both changes went in one save');
  });

  await run('Reset in the dialog gives a command its shipped key back', async (_tab, host) => {
    keyShortcutManager.setBindings('undo', [{ mod: true, key: 'y' }]);
    const dialog = capture(host, 'undo');
    click(dialog, 'shortcut-capture-reset');
    await nextTask();
    assert(!keyShortcutManager.isCustomised('undo'), 'undo is back to its shipped key');
    assert(!openDialog(), 'the dialog has closed');
    assert(!rowOf(host, 'undo').querySelector('.shortcut-custom-mark'), 'and is no longer marked');
  });

  await run('Remove in the dialog leaves a command without a key', async (_tab, host) => {
    const dialog = capture(host, 'undo');
    assert(!dialog.querySelector('button.shortcut-capture-reset'), 'a command with its shipped key offers no Reset');
    click(dialog, 'shortcut-capture-remove');
    await nextTask();
    assert(keyShortcutManager.isCustomised('undo') && keyShortcutManager.getBindings('undo').length === 0, 'undo has no key');
    assert(!!rowOf(host, 'undo').querySelector('.shortcut-none'), 'the row says so');
  });

  await run('a change made elsewhere is drawn', (_tab, host) => {
    keyShortcutManager.replaceOverrides({ [mac ? 'mac' : 'other']: { undo: [{ mod: true, key: 'k' }] } });
    assert(keysOf(rowOf(host, 'undo'))[0] === keyShortcutManager.formatKeyBinding({ mod: true, key: 'k' }),
      'the row shows the key another window chose');
  });

  await run('a key wired into code is listed but cannot be changed', (_tab, host) => {
    assert(!rowOf(host, 'pause-conversation').querySelector('button.shortcut-keys'), 'Pause\u2019s keys are no button');
  });

  await run('a window showing another computer\u2019s server lists the keys but changes none', (tab, host) => {
    document.documentElement.dataset.remoteViewer = '1';
    tab.render();
    assert(!host.querySelector('button.shortcut-keys') && !host.querySelector('.shortcuts-reset-all'),
      'no row may be changed there');
    assert(keysOf(rowOf(host, 'undo')).length === 1, 'the keys are still shown');
  });

  await run('under en-XA every word the editor adds is pseudo-localised', async (tab, host) => {
    const body = await fetchJson(apiUrl(`/i18n/catalog?locale=${PSEUDO_LOCALE}`));
    registerCatalog('shortcuts-tab-test', PSEUDO_LOCALE, body?.messages || {});
    const previous = setLocale(PSEUDO_LOCALE);
    try {
      keyShortcutManager.setBindings('toggle-tool-grouping', []);
      keyShortcutManager.setBindings('redo', [{ mod: true, key: 'y' }]);
      tab.render();
      /** @type {string[]} */
      const shown = [];
      /** @param {ParentNode} scope */
      const collect = (scope) => {
        for (const node of scope.querySelectorAll('.shortcuts-scope-note, .shortcuts-reset-all, .shortcut-none, '
          + '.shortcut-capture-prompt, .shortcut-capture-notice:not(:empty), .modal-title, .modal-footer button, '
          + '.shortcut-capture-extras button')) {
          shown.push((node.textContent || '').trim());
        }
        for (const node of scope.querySelectorAll('button.shortcut-keys, .shortcut-custom-mark')) {
          shown.push(node.getAttribute('title') || '');
        }
      };
      collect(host);
      const dialog = capture(host, 'redo');
      collect(dialog);
      press('q');
      collect(dialog);
      press('f', { mod: true });
      collect(dialog);
      press('Escape');
      assert(shown.length >= 10, `expected the editor's text, found ${shown.length} strings`);
      // A key's own label (⌘B, Ctrl+Shift+B) is not a word, so it is dropped first.
      const words = shown.map((s) => s.replace(/(?:Ctrl|Shift|Alt|[⌘⇧⌥⌃])[+]?/g, '').replace(/\b[A-Z]\b/g, '').trim()).filter(Boolean);
      const raw = words.filter((s) => !isPseudoLocalized(s));
      assert(raw.length === 0, `plain English under en-XA: ${JSON.stringify(raw)}`);
    } finally {
      setLocale(previous);
      unregisterCatalog('shortcuts-tab-test');
    }
  });

  return { passed, failed, errors };
}
