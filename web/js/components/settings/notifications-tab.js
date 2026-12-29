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

import { setNotifyEnabled, previewChime } from '../../utils/attention-manager.js';
import {
  getAttentionPrefs,
  setSoundMode,
  setChimeParam,
  resetChimeParams,
  randomizeChimeParams,
  setSoundscapePrefs,
  SOUND_MODES,
  ATTENTION_PREFS_EVENT,
} from '../../utils/attention-prefs.js';
import { chimePatterns, chimeSounds } from '../../utils/chime-synth.js';
import { unlockAudio } from '../../utils/audio-engine.js';
import { availableSoundscapes, onSoundscapesChanged, resolveSoundscape } from '../../services/sonic/soundscapes.js';
import { startPreview, stopPreview, setPreviewVolume, isPreviewing } from '../../services/sonic/preview.js';
import { labPort } from '../../services/sonic/lab-port.js';
import { liveMute } from '../../services/sonic/live-mute.js';
import { buildSelectRow } from './appearance-tab.js';
import { createRotary } from '../rotary.js';
import { t, translator } from '../../../sdk/lib/i18n.js';
import { SOUND_PURPOSES } from '../../../sdk/soundscape.js';

/** The sounds Settings asks you to know: the ones that ask something of you, by purpose id. */
const SOUNDS_TO_KNOW = Object.freeze(['call-question', 'call-approval', 'done', 'failed']);

/**
 * A sound mode's name in the Sounds menu.
 * @param {import('../../utils/attention-prefs.js').SoundMode} mode - The mode.
 * @returns {string} Its name, in the UI language.
 */
function soundModeLabel(mode) {
  if (mode === 'chimes') return t('Chimes');
  if (mode === 'soundscape') return t('Soundscape');
  return t('No sound');
}

/** Numbers the toggle rows' checkbox ids, which must be unique per document. */
let toggleRowCount = 0;

/**
 * Build a labelled on/off toggle row matching the keyless-provider toggle markup
 * (`.provider-toggle-wrapper` > checkbox + `.toggle-switch` label). Shared by
 * most settings tabs, so it lives at module scope rather than on any one tab. The checkbox id is a counter, not derived from the label: a
 * translated label may have no Latin letters to make one from.
 * @param {string} name - Control label, already translated.
 * @param {string} description - Sub-label hint, already translated.
 * @param {boolean} checked - Initial state.
 * @param {(on: boolean) => void} onChange - Called with the new state.
 * @returns {{row: HTMLElement, input: HTMLInputElement}} The row and its checkbox input.
 */
export function buildToggleRow(name, description, checked, onChange) {
  const row = document.createElement('div');
  row.className = 'settings-group provider-field';

  const info = document.createElement('div');
  info.className = 'provider-info';
  const nameEl = document.createElement('div');
  nameEl.className = 'provider-name';
  nameEl.textContent = name;
  const desc = document.createElement('div');
  desc.className = 'provider-description';
  desc.textContent = description;
  info.appendChild(nameEl);
  info.appendChild(desc);

  const ctrl = document.createElement('div');
  ctrl.className = 'provider-control';
  const wrapper = document.createElement('div');
  wrapper.className = 'provider-toggle-wrapper';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'provider-toggle u-visually-hidden';
  input.id = `attention-toggle-${++toggleRowCount}`;
  input.checked = checked;
  const label = document.createElement('label');
  label.setAttribute('for', input.id);
  label.className = 'toggle-switch';
  input.addEventListener('change', () => onChange(input.checked));
  wrapper.appendChild(input);
  wrapper.appendChild(label);
  ctrl.appendChild(wrapper);

  row.appendChild(info);
  row.appendChild(ctrl);
  return { row, input };
}

/**
 * Notifications tab: this machine's attention prefs. First the Sounds menu —
 * no sound, chimes, or a soundscape, the same choice as the header bell's menu —
 * then the chime's voice (also what plays in Soundscape mode when the room can't be
 * heard), the chosen soundscape, its volume and Preview
 * (services/sonic/soundscape-player.js), the Sounds to know with the way to the
 * Soundscape Lab, and the out-of-app signal switch. What a
 * conversation's tab may do to get noticed is on the Conversations tab
 * (conversations-tab.js). All values are read synchronously from the prefs
 * cache, so it renders eagerly with no server fetch, and keeps its controls in
 * sync with the header bell via ATTENTION_PREFS_EVENT.
 *
 * The ambient Preview plays only while you are here to hear it: leaving the
 * tab, closing Settings, choosing No sound (here, from the bell or in another
 * window) or opening the Soundscape Lab stops it. An extension reload redraws
 * the tab, so the soundscape menu lists what is installed now, and stops a
 * Preview that may be playing a class that has just been replaced.
 */
export class NotificationsTab {
  /**
   * @param {HTMLElement} host - The settings-panel element (DOM query scope).
   */
  constructor(host) {
    /** @type {HTMLElement} @private */
    this.host = host;
    /** @type {((e: Event) => void)|null} @private - Re-syncs the Notifications controls when prefs change elsewhere (e.g. the header bell). */
    this._onAttentionPrefs = null;
    /** @type {(() => void)|null} @private - Detaches `_onAttentionPrefs`; null while it is not listening. */
    this._attentionPrefsOff = null;
    /** @type {(() => void)|null} @private - Detaches the extension-reload listener; null while it is not listening. */
    this._reloadOff = null;
  }

  /** Eager render into the tab's section (called from the shell's render()). */
  render() {
    this.renderNotificationsForm();
  }

  /** Listen for prefs changed elsewhere, once a render has drawn the controls, and for extension reloads. Idempotent. */
  connect() {
    const handler = this._onAttentionPrefs;
    if (handler && !this._attentionPrefsOff) {
      window.addEventListener(ATTENTION_PREFS_EVENT, handler);
      this._attentionPrefsOff = () => window.removeEventListener(ATTENTION_PREFS_EVENT, handler);
    }
    this._reloadOff ??= onSoundscapesChanged(() => {
      stopPreview();
      this.renderNotificationsForm();
    });
  }

  /** The tab was left: its Preview stops. */
  hide() {
    stopPreview();
  }

  /** Settings closed: its Preview stops. */
  close() {
    stopPreview();
  }

  /**
   * Element disconnected: drop the listeners and stop a playing ambient
   * preview. connect() takes the listeners again.
   */
  dispose() {
    this._unlisten();
    this._reloadOff?.();
    this._reloadOff = null;
    stopPreview();
  }

  /**
   * Drop the prefs listeners.
   * @private
   */
  _unlisten() {
    this._attentionPrefsOff?.();
    this._attentionPrefsOff = null;
  }

  /**
   * Render the Notifications tab. Reads initial values from
   * {@link getAttentionPrefs} (cached, no server fetch) and keeps every control
   * in sync with prefs changed elsewhere via {@link ATTENTION_PREFS_EVENT} — so
   * the Sounds menu and the header bell always show the same mode.
   * @private
   */
  renderNotificationsForm() {
    const container = this.host.querySelector('#notifications-form');
    if (!container) return;
    const prefs = getAttentionPrefs();

    container.innerHTML = '';

    // ── What this machine hears ───────────────────────────────────────
    // The same pref the header bell's menu sets; either follows the other
    // through ATTENTION_PREFS_EVENT.
    const modeRow = buildSelectRow({
      id: 'notifications-sound-mode',
      name: t('Sounds'),
      description: t('What this computer plays when agents work or need you. One window plays at a time. Also set from the header bell.'),
      options: SOUND_MODES.map((mode) => ({ value: mode, label: soundModeLabel(mode) })),
      value: prefs.soundMode,
    });
    modeRow.select.addEventListener('change', () => {
      // Choosing what to hear wins over an audition (the Preview, the
      // Soundscape Lab) and its mute, in any window.
      liveMute().requestRelease();
      stopPreview();
      setSoundMode(/** @type {import('../../utils/attention-prefs.js').SoundMode} */ (modeRow.select.value));
    });
    container.appendChild(modeRow.row);

    // ── Chime voice controls (abstract, 0..1) ──────────────────────────
    const chimeRow = this._buildChimeControlsRow(prefs.chime);
    container.appendChild(chimeRow.row);

    // ── Soundscapes: the soundscape, its volume, a preview ──────────────
    const soundscape = this._buildSoundscapeRow(container);
    const toKnow = this._buildSoundsToKnowRow(container);

    // The conversation's tab in the bar ALWAYS flashes when it needs you — that's
    // not a setting. This toggle governs only the extra out-of-app signal, which
    // differs by mode: a Dock-icon bounce in the desktop app, or a marker on this
    // browser tab's title in a browser. The copy names whichever one applies.
    const desktopApp = document.documentElement.dataset.windowMode === '1';
    const notifyRow = buildToggleRow(
      desktopApp ? t('Bounce the Dock icon') : t('Flash the browser tab'),
      desktopApp
        ? t('When a conversation needs attention, bounce the app’s Dock icon.')
        : t('When a conversation needs attention, mark this browser tab’s title so you can spot it'),
      prefs.notify,
      (on) => setNotifyEnabled(on),
    );
    container.appendChild(notifyRow.row);

    // Keep this tab's controls in sync when prefs change elsewhere (the header
    // bell, or another open settings panel). The listener writes to the controls
    // this render drew, so a render replaces it.
    this._unlisten();
    this._onAttentionPrefs = () => {
      const p = getAttentionPrefs();
      // No sound, chosen anywhere, silences the Preview too.
      if (p.soundMode === 'off') stopPreview();
      modeRow.select.value = p.soundMode;
      notifyRow.input.checked = p.notify;
      chimeRow.controls.pattern.setValue(p.chime.pattern);
      chimeRow.controls.sound.setValue(p.chime.sound);
      chimeRow.controls.volume.setValue(p.chime.volume);
      soundscape.sync(p);
      toKnow.sync();
    };
    this.connect();
  }

  /**
   * Build the Soundscapes row: a soundscape menu, a volume rotary, and a Preview
   * button that plays a scripted turn (and stops it). The Preview plays in any
   * sound mode, so a soundscape can be heard before Soundscape is chosen.
   * @param {Element} container - Where to append it.
   * @returns {{sync: (p: import('../../utils/attention-prefs.js').AttentionPrefs) => void}} Re-syncs the controls.
   * @private
   */
  _buildSoundscapeRow(container) {
    const prefs = getAttentionPrefs().soundscape;
    const soundscapes = availableSoundscapes();
    const chosen = resolveSoundscape(prefs.key, soundscapes);

    const row = document.createElement('div');
    row.className = 'settings-group provider-field chime-controls-field';
    const info = document.createElement('div');
    info.className = 'provider-info';
    const name = document.createElement('div');
    name.className = 'provider-name';
    name.textContent = t('Soundscapes');
    const desc = document.createElement('div');
    desc.className = 'provider-description';
    desc.textContent = t('Quiet music that follows what your agents are doing, with a call when one needs you. Preview plays a short made-up turn.');
    // The chosen soundscape in its own words: what its work sounds like, and
    // that a sparse one (Quiet) keeps its alerts at full strength.
    const about = document.createElement('div');
    about.className = 'provider-description soundscape-about';
    /** @param {import('../../services/sonic/soundscapes.js').SoundscapeChoice|null} choice */
    const describe = (choice) => {
      const description = choice?.SoundscapeClass.MANIFEST?.description;
      about.textContent = description ? translator(choice.extensionId ?? '@juggler/core')(description) : '';
      about.hidden = !description;
    };
    describe(chosen);
    info.appendChild(name);
    info.appendChild(desc);
    info.appendChild(about);

    const ctrl = document.createElement('div');
    ctrl.className = 'provider-control chime-controls';
    const menus = document.createElement('div');
    menus.className = 'chime-menus';
    const soundscapeMenu = this._buildChimeSelect(t('Soundscape'), soundscapes.map((s) => ({ id: s.key, name: s.name })), chosen?.key ?? '', (v) => {
      // Asked before the release below, which stops a Preview along with the lab.
      const previewing = isPreviewing();
      liveMute().requestRelease();
      setSoundscapePrefs({ key: v });
      if (previewing) play();
    });
    soundscapeMenu.select.disabled = soundscapes.length === 0;
    menus.appendChild(soundscapeMenu.el);
    ctrl.appendChild(menus);

    const actions = document.createElement('div');
    actions.className = 'chime-actions';
    const volume = createRotary({ label: t('Volume'), value: prefs.volume, onInput: (v) => {
      setSoundscapePrefs({ volume: v });
      setPreviewVolume(v);
    } });
    actions.appendChild(volume.element);

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-sm btn-primary chime-preview-btn soundscape-preview-btn';
    previewBtn.disabled = soundscapes.length === 0;
    const label = () => { previewBtn.textContent = isPreviewing() ? t('Stop') : t('Preview'); };
    // Play the chosen soundscape from the start.
    const play = () => {
      const p = getAttentionPrefs().soundscape;
      const chosenNow = resolveSoundscape(p.key, availableSoundscapes());
      if (!chosenNow) return;
      startPreview({ SoundscapeClass: chosenNow.SoundscapeClass, soundscapeId: chosenNow.key, volume: p.volume, onEnd: label });
      label();
    };
    previewBtn.addEventListener('click', () => {
      unlockAudio();
      if (isPreviewing()) stopPreview();
      else play();
      label();
    });
    label();
    actions.appendChild(previewBtn);

    // The Soundscape Lab, on the chosen soundscape. Not where there is no lab (the sessions page).
    const lab = labPort();
    if (lab?.canOpen() && soundscapes.length > 0) {
      const labBtn = document.createElement('button');
      labBtn.type = 'button';
      labBtn.className = 'btn btn-sm btn-secondary';
      labBtn.textContent = t('Soundscape Lab');
      labBtn.title = t('Hear every sound the soundscape makes and what each means, or tune one');
      labBtn.addEventListener('click', () => {
        const choice = resolveSoundscape(getAttentionPrefs().soundscape.key, availableSoundscapes());
        lab.open(choice ? { soundscape: choice.key } : {});
        /** @type {{close?: () => void}} */ (/** @type {unknown} */ (this.host)).close?.();
      });
      actions.appendChild(labBtn);
    }
    ctrl.appendChild(actions);

    row.appendChild(info);
    row.appendChild(ctrl);
    container.appendChild(row);

    return {
      sync: (p) => {
        const now = resolveSoundscape(p.soundscape.key, availableSoundscapes());
        soundscapeMenu.setValue(now?.key ?? '');
        describe(now);
        volume.setValue(p.soundscape.volume);
      },
    };
  }

  /**
   * Build Sounds to know: the few sounds of the chosen soundscape you must act
   * on, one play button each, played alone through the Soundscape Lab; and the
   * way to the lab's Explore, for every other sound. Nothing is drawn where no
   * soundscape loads or there is no lab (the sessions page).
   * @param {Element} container - Where to append it.
   * @returns {{sync: () => void}} Re-reads the chosen soundscape's own labels.
   * @private
   */
  _buildSoundsToKnowRow(container) {
    const lab = labPort();
    if (!lab || availableSoundscapes().length === 0) return { sync: () => {} };
    const chosen = () => resolveSoundscape(getAttentionPrefs().soundscape.key, availableSoundscapes());

    const row = document.createElement('div');
    row.className = 'settings-group provider-field chime-controls-field';
    const info = document.createElement('div');
    info.className = 'provider-info';
    const name = document.createElement('div');
    name.className = 'provider-name';
    name.textContent = t('Sounds to know');
    const desc = document.createElement('div');
    desc.className = 'provider-description';
    desc.textContent = t('The sounds that ask something of you, in the chosen soundscape. Each plays alone.');
    info.appendChild(name);
    info.appendChild(desc);

    const ctrl = document.createElement('div');
    ctrl.className = 'provider-control chime-controls';
    const actions = document.createElement('div');
    actions.className = 'chime-actions';
    /** @type {{button: HTMLButtonElement, purpose: import('juggler/soundscape').SoundPurpose}[]} */
    const buttons = [];
    for (const id of SOUNDS_TO_KNOW) {
      const purpose = SOUND_PURPOSES.find((p) => p.id === id);
      if (!purpose) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm btn-secondary';
      button.textContent = t(purpose.name);
      button.addEventListener('click', () => {
        const choice = chosen();
        if (!choice) return;
        unlockAudio();
        lab.hearOnce(choice, purpose);
      });
      buttons.push({ button, purpose });
      actions.appendChild(button);
    }
    if (lab.canOpen()) {
      const explore = document.createElement('button');
      explore.type = 'button';
      explore.className = 'btn btn-sm btn-ghost';
      explore.textContent = t('Explore all the sounds →');
      explore.addEventListener('click', () => {
        const choice = chosen();
        lab.open({ mode: 'explore', ...(choice ? { soundscape: choice.key } : {}) });
        /** @type {{close?: () => void}} */ (/** @type {unknown} */ (this.host)).close?.();
      });
      actions.appendChild(explore);
    }
    ctrl.appendChild(actions);
    row.appendChild(info);
    row.appendChild(ctrl);
    container.appendChild(row);

    // Each button's tooltip says what the sound means, with the soundscape's own word for it.
    const sync = () => {
      const choice = chosen();
      const own = translator(choice?.extensionId ?? '@juggler/core');
      for (const { button, purpose } of buttons) {
        const label = choice?.SoundscapeClass.MANIFEST?.sounds?.[purpose.id];
        button.title = label ? t('{label}: {meaning}', { label: own(label), meaning: t(purpose.meaning) }) : t(purpose.meaning);
      }
    };
    sync();
    return { sync };
  }

  /**
   * Build the chime customisation section: a Pattern popup and a Sound popup (the
   * curated menus), a Volume rotary, and the preview/random/reset buttons.
   * @param {import('../../utils/chime-synth.js').ChimeParams} chime
   * @returns {{row: HTMLElement, controls: {pattern: {setValue: (v: string) => void}, sound: {setValue: (v: string) => void}, volume: {setValue: (v: number) => void}}}} The row and named controls.
   * @private
   */
  _buildChimeControlsRow(chime) {
    const row = document.createElement('div');
    row.className = 'settings-group provider-field chime-controls-field';

    const info = document.createElement('div');
    info.className = 'provider-info';
    const name = document.createElement('div');
    name.className = 'provider-name';
    name.textContent = t('Chime');
    const desc = document.createElement('div');
    desc.className = 'provider-description';
    desc.textContent = t('Plays when a conversation needs you, and in Soundscape mode when its call can’t be heard. Pick a pattern and sound, set the volume, and preview it.');
    info.appendChild(name);
    info.appendChild(desc);

    const ctrl = document.createElement('div');
    ctrl.className = 'provider-control chime-controls';

    // The two curated popup menus (tune + timbre).
    const menus = document.createElement('div');
    menus.className = 'chime-menus';
    const pattern = this._buildChimeSelect(t('Pattern'), chimePatterns(), chime.pattern, (v) => {
      setChimeParam('pattern', v);
      previewChime();
    });
    const sound = this._buildChimeSelect(t('Sound'), chimeSounds(), chime.sound, (v) => {
      setChimeParam('sound', v);
      previewChime();
    });
    menus.appendChild(pattern.el);
    menus.appendChild(sound.el);
    ctrl.appendChild(menus);

    // The volume rotary sits with the preview/reset buttons on the action row.
    const actions = document.createElement('div');
    actions.className = 'chime-actions';
    const volume = createRotary({ label: t('Volume'), value: chime.volume, onInput: (v) => setChimeParam('volume', v), onRelease: () => previewChime() });
    actions.appendChild(volume.element);

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-sm btn-primary chime-preview-btn';
    previewBtn.textContent = t('Preview');
    previewBtn.addEventListener('click', () => previewChime());
    actions.appendChild(previewBtn);

    // Roll a new pattern + sound. Both menus re-sync from the prefs event, same
    // as Reset; previewing is the point of the button, so there's no silent roll.
    const randomBtn = document.createElement('button');
    randomBtn.type = 'button';
    randomBtn.className = 'btn btn-sm btn-secondary chime-random-btn';
    randomBtn.textContent = t('Random');
    randomBtn.addEventListener('click', () => {
      randomizeChimeParams();
      previewChime();
    });
    actions.appendChild(randomBtn);

    // Reset every control to the default voice. The resulting prefs event
    // re-syncs the menus/rotary via _onAttentionPrefs, then we preview it.
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-sm btn-secondary chime-reset-btn';
    resetBtn.textContent = t('Reset');
    resetBtn.addEventListener('click', () => {
      resetChimeParams();
      previewChime();
    });
    actions.appendChild(resetBtn);

    ctrl.appendChild(actions);

    row.appendChild(info);
    row.appendChild(ctrl);
    return { row, controls: { pattern, sound, volume } };
  }

  /**
   * Build one labelled popup menu (a native `<select>`) for a curated chime list.
   * @param {string} name - Control label, already translated.
   * @param {Array<{id: string, name: string}>} options - The menu entries; names are English source, translated here.
   * @param {string} value - The currently selected id.
   * @param {(v: string) => void} onChange - Called with the new id on selection.
   * @returns {{el: HTMLElement, select: HTMLSelectElement, setValue: (v: string) => void}} The wrapper, select, and setter.
   * @private
   */
  _buildChimeSelect(name, options, value, onChange) {
    const wrap = document.createElement('label');
    wrap.className = 'chime-select-field';

    const label = document.createElement('span');
    label.className = 'chime-select-label';
    label.textContent = name;

    const select = document.createElement('select');
    select.className = 'chime-select field-input';
    select.setAttribute('aria-label', name);
    for (const opt of options) {
      const el = document.createElement('option');
      el.value = opt.id;
      el.textContent = t(opt.name);
      select.appendChild(el);
    }
    const setValue = (/** @type {string} */ v) => {
      select.value = v;
      // A stored id no longer in the list (a removed entry) leaves value unset;
      // fall back to the first option so the menu always shows a real choice.
      if (!select.value && select.options.length) select.selectedIndex = 0;
    };
    setValue(value);
    select.addEventListener('change', () => onChange(select.value));

    wrap.appendChild(label);
    wrap.appendChild(select);
    return { el: wrap, select, setValue };
  }
}
