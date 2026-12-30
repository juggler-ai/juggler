//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * Settings → Notifications: the Sounds menu (kept in step with the header
 * bell), the chime controls, the soundscape controls and the Dock/tab switch.
 *
 * Under the en-XA pseudo-locale every word the tab shows — row names and
 * descriptions, the chime menus and their entries, the rotary, the buttons, and
 * their accessible names — must come out accented, in both the desktop-app and
 * the browser wording of the out-of-app signal row.
 *
 * Each toggle's checkbox is tied to its switch by an id that does not depend on
 * the label's language: two rows must never share one, however their names
 * translate.
 *
 * The ambient Preview plays only while Settings is there to hear it: in the
 * real panel, leaving the tab or closing Settings stops it, and so does No
 * sound chosen anywhere. A Preview left playing after Settings closed is a
 * made-up turn heard over real work with no button to stop it.
 * @module unit-tests/notifications-tab-test
 */

import { assert } from '../utilities/test-helpers.js';
import Soundscape from '../../sdk/soundscape.js';
import { NotificationsTab, buildToggleRow } from '../../js/components/settings/notifications-tab.js';
import { getAttentionPrefs, saveAttentionPrefs } from '../../js/utils/attention-prefs.js';
import { provideSoundscapes, soundscapesChanged } from '../../js/services/sonic/soundscapes.js';
import { isPreviewing, __setPreviewDepsForTests, stopPreview } from '../../js/services/sonic/preview.js';
import '../../js/components/settings-panel.js';
import { fetchJson } from '../../js/services/http.js';
import { apiUrl } from '../../js/utils/api-url.js';
import {
  setLocale, registerCatalog, unregisterCatalog, isPseudoLocalized, PSEUDO_LOCALE,
} from '../../sdk/lib/i18n.js';

/**
 * @typedef {object} TestResult
 * @property {number} passed The count of assertions that succeeded.
 * @property {number} failed The count of assertions that threw.
 * @property {string[]} errors The collected failure messages.
 */

/**
 * Render the tab into a fresh host.
 * @returns {{host: HTMLElement, tab: NotificationsTab}} The host and the tab.
 */
function mount() {
  const host = document.createElement('div');
  host.innerHTML = '<div id="notifications-form"></div>';
  document.body.appendChild(host);
  const tab = new NotificationsTab(host);
  tab.render();
  return { host, tab };
}

/**
 * Every string a host shows: its text nodes, and its accessible names, titles
 * and placeholders.
 * @param {HTMLElement} host
 * @returns {string[]} The strings, trimmed, empty ones dropped.
 */
function shownStrings(host) {
  /** @type {string[]} */
  const shown = [];
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.textContent || '').trim();
    if (text) shown.push(text);
  }
  for (const el of host.querySelectorAll('[aria-label], [title], [placeholder]')) {
    for (const attr of ['aria-label', 'title', 'placeholder']) {
      const v = el.getAttribute(attr);
      if (v) shown.push(v);
    }
  }
  return shown;
}

/**
 * @param {object} _ctx
 * @returns {Promise<TestResult>} Resolves with the aggregated test result.
 */
export async function runTests(_ctx) {
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];

  /**
   * @param {string} label
   * @param {() => Promise<void>} fn
   */
  const run = async (label, fn) => {
    try {
      await fn();
      passed++;
    } catch (e) {
      failed++;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  await run('toggle ids are unique even when two names share no Latin letters', async () => {
    const a = buildToggleRow('通知', 'x', false, () => {});
    const b = buildToggleRow('声音', 'y', false, () => {});
    assert(a.input.id && b.input.id, 'both checkboxes have an id');
    assert(a.input.id !== b.input.id, `ids collide: ${JSON.stringify(a.input.id)}`);
    const label = a.row.querySelector('label.toggle-switch');
    assert(label && label.getAttribute('for') === a.input.id, 'the switch is tied to its own checkbox');
  });

  await run('under en-XA every visible string is pseudo-localised', async () => {
    const body = await fetchJson(apiUrl(`/i18n/catalog?locale=${PSEUDO_LOCALE}`));
    assert(body && Object.keys(body.messages || {}).length > 0, 'the en-XA catalogue is empty');
    registerCatalog('notifications-tab-test', PSEUDO_LOCALE, body.messages);
    const previous = setLocale(PSEUDO_LOCALE);
    const root = document.documentElement;
    const savedWindowMode = root.dataset.windowMode;
    const savedMode = getAttentionPrefs().soundMode;
    try {
      // The out-of-app signal row is worded for the desktop app or for a
      // browser; both wordings are checked, ambient sounds on in one and off
      // in the other.
      for (const windowMode of ['1', '']) {
        if (windowMode) root.dataset.windowMode = windowMode;
        else delete root.dataset.windowMode;
        saveAttentionPrefs({ soundMode: windowMode ? 'chimes' : 'soundscape' });
        const { host, tab } = mount();
        try {
          const shown = shownStrings(host);
          assert(shown.length >= 20, `expected the tab's text, found ${shown.length} strings`);
          const raw = shown.filter((s) => !isPseudoLocalized(s));
          assert(raw.length === 0, `plain English under en-XA (windowMode ${JSON.stringify(windowMode)}): ${JSON.stringify(raw)}`);
          const mode = /** @type {HTMLSelectElement|null} */ (host.querySelector('#notifications-sound-mode'));
          assert(mode !== null, 'the tab has no Sounds menu');
          assert(mode?.value === (windowMode ? 'chimes' : 'soundscape'), `the Sounds menu shows ${mode?.value}`);
        } finally {
          tab.dispose();
          host.remove();
        }
      }
    } finally {
      saveAttentionPrefs({ soundMode: savedMode });
      if (savedWindowMode === undefined) delete root.dataset.windowMode;
      else root.dataset.windowMode = savedWindowMode;
      setLocale(previous);
      unregisterCatalog('notifications-tab-test');
    }
  });

  await run('one Sounds menu sets the mode and follows the bell; no sound switch is left', async () => {
    const savedMode = getAttentionPrefs().soundMode;
    saveAttentionPrefs({ soundMode: 'chimes' });
    const { host, tab } = mount();
    try {
      const mode = /** @type {HTMLSelectElement|null} */ (host.querySelector('#notifications-sound-mode'));
      if (!mode) throw new Error('the tab has no Sounds menu');
      assert(Array.from(mode.options).map((o) => o.value).join() === 'off,chimes,soundscape',
        `expected the three modes, got ${Array.from(mode.options).map((o) => o.value).join()}`);
      assert(mode.value === 'chimes', `the menu should show the mode in force, got ${mode.value}`);
      mode.value = 'soundscape';
      mode.dispatchEvent(new Event('change'));
      assert(getAttentionPrefs().soundMode === 'soundscape', `choosing Soundscape should set it, got ${getAttentionPrefs().soundMode}`);
      // The bell, or another window, changes the mode.
      saveAttentionPrefs({ soundMode: 'off' });
      assert(mode.value === 'off', `the menu should follow a change made elsewhere, got ${mode.value}`);
      const switches = host.querySelectorAll('input.provider-toggle');
      assert(switches.length === 1, `only the Dock/tab switch should remain, found ${switches.length} switches`);
    } finally {
      tab.dispose();
      host.remove();
      saveAttentionPrefs({ soundMode: savedMode });
    }
  });

  await run('in the real panel, leaving the tab, closing Settings or choosing No sound stops the Preview', async () => {
    class Silent extends Soundscape {
      static MANIFEST = { id: 'silent', name: 'Silent', version: '1.0.0', description: 'Plays nothing' };

      /** @returns {import('juggler/soundscape').SoundEnsemble} Nothing. */
      createEnsemble() {
        const nothing = () => {};
        return {
          createPerformer: () => ({ setState: nothing, gesture: nothing, signal: nothing, setLevels: nothing, restore: nothing, dispose: nothing }),
          advance: nothing, roomChanged: nothing, dispose: nothing,
        };
      }
    }
    const savedMode = getAttentionPrefs().soundMode;
    saveAttentionPrefs({ soundMode: 'chimes' });
    const wasSource = provideSoundscapes(() => [{ key: 'test/silent', name: 'Silent', SoundscapeClass: Silent }]);
    // The audio never starts, so the Preview stays on Stop with nothing heard.
    const mute = { hold() {}, release() {}, onReleaseRequested: () => () => {} };
    const restoreDeps = __setPreviewDepsForTests({ runOnContext: () => {}, mute: () => mute });
    const panel = /** @type {any} */ (document.createElement('settings-panel'));
    document.body.appendChild(panel);
    try {
      panel.switchTab('notifications');
      const button = () => /** @type {HTMLButtonElement|null} */ (panel.querySelector('.soundscape-preview-btn'));
      const play = () => {
        const b = button();
        if (!b) throw new Error('the tab has no soundscape Preview button');
        b.click();
        assert(isPreviewing() && b.textContent === 'Stop', `Preview did not start (${b.textContent})`);
      };

      play();
      panel.switchTab('appearance');
      assert(!isPreviewing(), 'leaving the Notifications tab left the Preview playing');
      assert(button()?.textContent === 'Preview', `the button still says ${button()?.textContent}`);

      panel.switchTab('notifications');
      play();
      panel.close();
      assert(!isPreviewing(), 'closing Settings left the Preview playing');

      panel.switchTab('notifications');
      play();
      saveAttentionPrefs({ soundMode: 'off' });
      assert(!isPreviewing(), 'No sound, chosen elsewhere, left the Preview playing');

      // An extension disabled: its soundscape leaves the menu, and a Preview of it stops.
      provideSoundscapes(() => [{ key: 'test/other', name: 'Other', SoundscapeClass: Silent }]);
      play();
      // What app.js does on REGISTRIES_RELOADED.
      soundscapesChanged();
      assert(!isPreviewing(), 'an extension reload left a Preview of a replaced class playing');
      const menu = /** @type {HTMLSelectElement|null} */ (panel.querySelector('#notifications-form select.chime-select[aria-label="Soundscape"]'));
      const keys = Array.from(menu?.options ?? []).map((o) => o.value).join(',');
      assert(keys === 'test/other', `after the reload the soundscape menu lists ${keys || '(nothing)'}`);
    } finally {
      stopPreview();
      panel.remove();
      restoreDeps();
      provideSoundscapes(wasSource);
      saveAttentionPrefs({ soundMode: savedMode });
    }
  });

  return { passed, failed, errors };
}
