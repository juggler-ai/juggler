//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * shortcut-store unit tests: where the user's keyboard shortcuts are kept.
 *
 * Both homes are driven through a stand-in transport — the desktop app's
 * control endpoint is fixed when a page loads, so no lane has a real one. The
 * Machine realm's own rules (a remote viewer never writes to the server) are
 * prefs-test's; this suite proves the store hands its set to the right home
 * and adopts what each home tells it. Every case puts the shortcut table, the
 * transport and the stored values back as it found them.
 * @module unit-tests/shortcut-store-test
 */

import { assert } from '../utilities/test-helpers.js';
import keyShortcutManager, { isMac } from '../../js/services/key-shortcut-manager.js';
import {
  startShortcutStore, setShortcut, resetAllShortcuts, shortcutsEditable,
  SHORTCUTS_PREF, APP_SHORTCUTS_EVENT, __setShortcutTransportForTests,
} from '../../js/services/shortcut-store.js';
import { cachedMachinePref, setMachinePref, getDevicePref, setDevicePref } from '../../js/services/prefs.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed - Number of passed tests.
 * @property {number} failed - Number of failed tests.
 * @property {string[]} errors - Error messages for failed tests.
 */

/**
 * A stand-in for the desktop app's control endpoint, recording every action.
 * @param {boolean} keptByApp - Whether it keeps the shortcuts.
 * @param {Record<string, any>} [replies] - What each action answers.
 * @returns {{transport: any, calls: Array<{action: string, body: any}>}} The stand-in and its record.
 */
function standIn(keptByApp, replies = {}) {
  /** @type {Array<{action: string, body: any}>} */
  const calls = [];
  return {
    calls,
    transport: {
      keptByApp: () => keptByApp,
      post: async (/** @type {string} */ action, /** @type {any} */ body) => {
        calls.push({ action, body });
        return replies[action] ?? null;
      },
    },
  };
}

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
  const family = mac ? 'mac' : 'other';
  const otherFamily = mac ? 'other' : 'mac';

  /**
   * Run a case, restoring everything it could have changed.
   * @param {string} label
   * @param {() => (void|Promise<void>)} fn
   */
  const run = async (label, fn) => {
    const savedOverrides = keyShortcutManager.overrides();
    const savedDevice = getDevicePref(SHORTCUTS_PREF, null);
    const savedMachine = cachedMachinePref(SHORTCUTS_PREF, null);
    const savedRemote = document.documentElement.dataset.remoteViewer;
    keyShortcutManager.replaceOverrides({});
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      __setShortcutTransportForTests();
      keyShortcutManager.replaceOverrides(savedOverrides);
      setDevicePref(SHORTCUTS_PREF, savedDevice);
      await setMachinePref(SHORTCUTS_PREF, savedMachine);
      if (savedRemote === undefined) delete document.documentElement.dataset.remoteViewer;
      else document.documentElement.dataset.remoteViewer = savedRemote;
    }
  };

  await run('a browser keeps its shortcuts as a machine preference', async () => {
    const { transport, calls } = standIn(false);
    __setShortcutTransportForTests(transport);
    await startShortcutStore();
    await setShortcut('undo', [{ mod: true, shift: false, key: 'y' }]);
    const stored = cachedMachinePref(SHORTCUTS_PREF, null);
    assert(stored?.[family]?.undo?.[0]?.key === 'y', `the machine preference holds the key: ${JSON.stringify(stored)}`);
    assert(calls.length === 0, 'nothing is asked of an app that does not keep them');
    await setShortcut('undo', null);
    assert(cachedMachinePref(SHORTCUTS_PREF, 'forgotten') === 'forgotten', 'a set with nothing in it is forgotten, not stored empty');
  });

  await run('a browser adopts a machine preference another window changed', async () => {
    __setShortcutTransportForTests(standIn(false).transport);
    await startShortcutStore();
    await setMachinePref(SHORTCUTS_PREF, { [family]: { redo: [{ mod: true, key: 'u' }] }, [otherFamily]: {} });
    window.dispatchEvent(new CustomEvent('juggler:shortcuts-pref-changed'));
    assert(keyShortcutManager.getBinding('redo')?.key === 'u', 'the changed set is in force');
  });

  await run('a desktop window reads its shortcuts from the app, then follows what it is told', async () => {
    const { transport } = standIn(true, {
      shortcuts: { overrides: { [family]: { undo: [{ mod: true, key: 'y' }] }, [otherFamily]: {} } },
    });
    __setShortcutTransportForTests(transport);
    await startShortcutStore();
    assert(keyShortcutManager.getBinding('undo')?.key === 'y', 'the app\u2019s set is in force once it answers');
    assert(getDevicePref(SHORTCUTS_PREF, null)?.[family]?.undo?.[0]?.key === 'y',
      'and cached, so the next load starts with it');
    window.dispatchEvent(new CustomEvent(APP_SHORTCUTS_EVENT, {
      detail: { overrides: { [family]: { undo: [{ mod: true, key: 'k' }] }, [otherFamily]: {} } },
    }));
    assert(keyShortcutManager.getBinding('undo')?.key === 'k', 'a change from another window is in force');
  });

  await run('a desktop window starts from its cache before the app answers', async () => {
    setDevicePref(SHORTCUTS_PREF, { [family]: { undo: [{ mod: true, key: 'y' }] }, [otherFamily]: {} });
    __setShortcutTransportForTests(standIn(true).transport);
    const started = startShortcutStore();
    assert(keyShortcutManager.getBinding('undo')?.key === 'y', 'the cached set is in force at once');
    await started;
  });

  await run('a desktop window saves through the app', async () => {
    const { transport, calls } = standIn(true);
    __setShortcutTransportForTests(transport);
    await setShortcut('undo', [{ mod: true, shift: false, key: 'y' }]);
    const save = calls.find((c) => c.action === 'save-shortcuts');
    assert(save?.body?.overrides?.[family]?.undo?.[0]?.key === 'y', `the app is sent the whole set: ${JSON.stringify(calls)}`);
    assert(cachedMachinePref(SHORTCUTS_PREF, null) === null || cachedMachinePref(SHORTCUTS_PREF, null)?.[family]?.undo === undefined,
      'the machine preference is not the desktop\u2019s home for them');
  });

  await run('a desktop window hands the app its own keys on load and on every save', async () => {
    const { transport, calls } = standIn(true, { shortcuts: { overrides: null } });
    __setShortcutTransportForTests(transport);
    await startShortcutStore();
    const onLoad = calls.filter((c) => c.action === 'native-shortcuts');
    assert(onLoad.length === 1 && onLoad[0]?.body?.table?.['switch-window-1']?.[0]?.key === '1',
      `the shipped table is reported once the app has answered: ${JSON.stringify(onLoad)}`);
    await setShortcut('switch-window-1', []);
    const after = calls.filter((c) => c.action === 'native-shortcuts');
    const freed = after[1];
    assert(after.length === 2 && freed?.body?.table?.['switch-window-1']?.length === 0,
      'freeing ⌘1 is reported, so the app lets go of it');
    assert(!!freed && calls.findIndex((c) => c.action === 'save-shortcuts') < calls.lastIndexOf(freed),
      'the set is saved before the app is told what it made of it');
  });

  await run('a desktop window on another computer\u2019s server reads but never saves', async () => {
    const { transport, calls } = standIn(true);
    __setShortcutTransportForTests(transport);
    document.documentElement.dataset.remoteViewer = '1';
    assert(!shortcutsEditable(), 'the editor is read-only there');
    await setShortcut('undo', [{ mod: true, key: 'y' }]);
    assert(calls.length === 0 && keyShortcutManager.getBinding('undo')?.key === 'z', 'nothing changed or sent');
    delete document.documentElement.dataset.remoteViewer;
    assert(shortcutsEditable(), 'a window on this computer\u2019s server may save');
  });

  await run('reset all restores this platform\u2019s keys and leaves the other\u2019s', async () => {
    __setShortcutTransportForTests(standIn(true).transport);
    keyShortcutManager.replaceOverrides({
      [family]: { undo: [{ mod: true, key: 'y' }] }, [otherFamily]: { undo: [{ mod: true, key: 'u' }] },
    });
    await resetAllShortcuts();
    const all = keyShortcutManager.overrides();
    assert(Object.keys(all[family]).length === 0, 'this family\u2019s keys are reset');
    assert(all[otherFamily].undo?.[0]?.key === 'u', 'the other keyboard\u2019s are kept');
  });

  return { passed, failed, errors };
}
