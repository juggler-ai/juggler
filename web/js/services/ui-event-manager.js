//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

import { presentPopup } from '../utils/popup-surface.js';
import { applyMenuRoles, attachMenuKeyboard } from '../utils/menu-roles.js';
import { markPopupOpen } from '../utils/popup-manager.js';
import { attachSwipeDismiss } from '../utils/swipe-dismiss.js';
import { holdLifted } from '../utils/reorder-drag.js';
import { openSettings } from './settings-launcher.js';
import pinboardView from './pinboard-view.js';
import pinboardItemRegistry from '../registries/pinboard-item-registry.js';
import { uiPort } from './ui-port.js';
import { capabilityLabel } from '../utils/capability-label.js';
import { t } from '../../sdk/lib/i18n.js';

import { toggleTheme, THEME_MODE_EVENT } from '../utils/theme-manager.js';
import { renderThemeButton } from '../utils/theme-button.js';

/**
 * The header transcript-mode button's tooltip for a mode.
 * @param {import('../utils/tool-grouping-pref.js').TranscriptMode} mode - The mode in force.
 * @returns {string} The tooltip, in the UI language.
 */
export function toolGroupingTitle(mode) {
  return t('Transcript detail: {mode, select, grouped {Grouped} quiet {Quiet} other {Detailed}}', { mode });
}

/**
 * A transcript mode's name and what it shows, for the header's menu.
 * @param {import('../utils/tool-grouping-pref.js').TranscriptMode} mode - The mode.
 * @returns {{name: string, description: string}} Its row's text, in the UI language.
 */
function transcriptModeText(mode) {
  if (mode === 'grouped') {
    return { name: t('Grouped'), description: t('Consecutive tool uses folded into one item') };
  }
  if (mode === 'quiet') {
    return { name: t('Quiet'), description: t('Just your messages and the answers') };
  }
  return { name: t('Detailed'), description: t('Every step, as it happened') };
}

/**
 * The header bell's tooltip for a sound mode.
 * @param {import('../utils/attention-prefs.js').SoundMode} mode - The mode in force.
 * @returns {string} The tooltip, in the UI language.
 */
function soundModeTitle(mode) {
  return t('Sounds: {mode, select, chimes {Chimes} soundscape {Soundscape} other {No sound}}', { mode });
}

/**
 * A sound mode's name and what it does, for the bell's menu.
 * @param {import('../utils/attention-prefs.js').SoundMode} mode - The mode.
 * @returns {{name: string, description: string}} Its row's text, in the UI language.
 */
function soundModeText(mode) {
  if (mode === 'chimes') {
    return { name: t('Chimes'), description: t('A chime when an agent needs you or finishes') };
  }
  if (mode === 'soundscape') {
    return { name: t('Soundscape'), description: t('Hear your agents working, with a call when one needs you') };
  }
  return { name: t('No sound'), description: t('Alerts show on screen only') };
}

/**
 * The list of a header mode menu: its heading, then a radio row per mode —
 * the mode's glyph, as its button shows it while that mode is in force, beside
 * its name and what it does. The mode in force is the picker's value: a filled
 * row (`.menu-item-selected`, patterns/menus.css), said to a screen reader by
 * `aria-checked`. The caller adds any further rows, then gives the list its
 * roles and keyboard.
 * @template {string} M
 * @param {object} spec
 * @param {string} spec.title - The heading, in the UI language.
 * @param {readonly M[]} spec.modes - The modes, in order.
 * @param {M} spec.current - The mode in force.
 * @param {(mode: M) => {name: string, description: string}} spec.text - A mode's row text.
 * @param {(mode: M) => Element|null} spec.glyph - The button's glyph for a mode; the row shows a copy.
 * @param {(mode: M) => void} spec.choose - Run when a row is chosen.
 * @returns {HTMLMenuElement} The list.
 */
function modeMenuList({ title, modes, current, text, glyph, choose }) {
  const list = document.createElement('menu');
  list.appendChild(menuCaption(title));
  for (const mode of modes) {
    const row = modeMenuRow({ ...text(mode), checked: mode === current, glyph: glyph(mode), choose: () => choose(mode) });
    row.dataset.mode = mode;
    list.appendChild(row);
  }
  return list;
}

/**
 * A caption over a menu's rows.
 * @param {string} title - Its text, in the UI language.
 * @returns {HTMLLIElement} The caption.
 */
function menuCaption(title) {
  const heading = document.createElement('li');
  heading.className = 'menu-header menu-header-plain caps-label';
  heading.textContent = title;
  return heading;
}

/**
 * One row of a header mode menu: a glyph beside a name and what it does. A
 * radio row when `checked` is given, a plain item otherwise.
 * @param {object} spec
 * @param {string} spec.name - Its name, in the UI language.
 * @param {string} spec.description - What it does, in the UI language.
 * @param {boolean} [spec.checked] - Whether it is the choice in force; omit for a plain item.
 * @param {Element|null} spec.glyph - The glyph to show a copy of.
 * @param {() => void} spec.choose - Run when it is chosen.
 * @returns {HTMLLIElement} The row.
 */
function modeMenuRow({ name, description, checked, glyph, choose }) {
  const row = document.createElement('li');
  row.className = checked ? 'menu-item menu-item-selected mode-menu__item' : 'menu-item mode-menu__item';
  if (checked !== undefined) {
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(checked));
  }
  const mark = document.createElement('span');
  mark.className = 'mode-menu__glyph';
  mark.setAttribute('aria-hidden', 'true');
  if (glyph) mark.appendChild(glyph.cloneNode(true));
  const words = document.createElement('span');
  words.className = 'mode-menu__text';
  const label = document.createElement('span');
  label.className = 'menu-item-name';
  label.textContent = name;
  const detail = document.createElement('span');
  detail.className = 'mode-menu__description';
  detail.textContent = description;
  words.append(label, detail);
  row.append(mark, words);
  row.addEventListener('click', (e) => {
    e.stopPropagation();
    choose();
  });
  return row;
}
import { getAttentionPrefs, getSoundMode, setSoundMode, chooseSoundscape, SOUND_MODES, ATTENTION_PREFS_EVENT } from '../utils/attention-prefs.js';
import { liveMute } from './sonic/live-mute.js';
import { availableSoundscapes, resolveSoundscape } from './sonic/soundscapes.js';
import {
  TRANSCRIPT_MODES,
  transcriptModePref,
  toolGroupingOverride,
  setTranscriptMode,
  cycleTranscriptMode,
  TOOL_GROUPING_EVENT,
  TOOL_GROUPING_SCOPE_EVENT
} from '../utils/tool-grouping-pref.js';
import { zoomIn, zoomOut } from '../utils/zoom-manager.js';
import { setupHeaderOverflowMenu } from '../utils/header-overflow-menu.js';
import { headerOverflowItems, appMenuPlatform, foldedControls } from '../utils/header-overflow-items.js';
import { postWindowControl } from '../../sdk/lib/window-control.js';
import { isAutoNameEnabled } from './auto-name-setting.js';
import keyShortcutManager from './key-shortcut-manager.js';
import { recordUsage } from './guidance/usage-signals.js';

/**
 * UIEventManager
 *
 * Manages all DOM event listeners with proper cleanup tracking.
 * Centralizes event handling and ensures no memory leaks.
 * @class
 */
class UIEventManager {
  /**
   * @param {object} options - Configuration options
   * @param {function(string, string|null, *, Array<*>=, string[]=, import('../model/conversation.js').SendSchedule|null=, string[]=): void} options.onSendMessage - Callback when user sends message (message, threadItemId, messageThread, attachments, skills, schedule, reviewNotes)
   * @param {function(object): Promise<void>} options.onContextItemAction - Callback for context item actions
   * UI elements (conversationControls, contextPanel, conversationArea, composer) are per-tab.
   */
  constructor(options) {
    this._onSendMessage = options.onSendMessage;
    this._onContextItemAction = options.onContextItemAction;

    /** @type {Array<{element: EventTarget, event: string, handler: EventListenerOrEventListenerObject, options?: boolean|AddEventListenerOptions}>} @private */
    this._listeners = [];
    /**
     * Stops the bell following the lab's mute.
     * @type {(() => void)|undefined}
     * @private
     */
    this._offLabMute = undefined;

    /** @type {import('../model/session.js').default|null} @private */
    this._session = null;

    /** @type {(() => void)|null} @private */
    this._unregisterZoomIn = null;

    /** @type {(() => void)|null} @private */
    this._unregisterZoomOut = null;

    /** @type {(() => void)|null} @private */
    this._unregisterShowShortcuts = null;

    /** @type {(() => void)|null} @private */
    this._unregisterOpenSettings = null;

    /** @type {(() => void)|null} @private */
    this._unregisterToolGrouping = null;

    /**
     * Re-reads the grouping toggle's state; set once the button is wired.
     * @type {(() => void)|null} @private
     */
    this._reflectToolGrouping = null;

    /** @type {(() => void)|null} @private - Stops following conversation switches */
    this._unsubscribeSwitch = null;

    /** @type {(() => void)|null} @private */
    this._unregisterQuit = null;

    /** @type {{dispose: () => void}|null} @private */
    this._overflowMenu = null;

    /**
     * Popup-manager token, held for as long as the sidebar drawer is open.
     * @type {(() => void)|null} @private
     */
    this._releaseSidebarPopup = null;

    /**
     * Detaches the drawer's swipe-to-dismiss. Owned here rather than in
     * `_listeners`, which holds listener tuples a detach cannot be reduced to.
     * @type {(() => void)|null} @private
     */
    this._detachSidebarSwipe = null;
  }

  /**
   * Setup all event handlers
   */
  setupAll() {
    this._setupInputHandler();
    this._setupContextItemActions();
    this._setupZoomButtons();
    this._setupThemeButton();
    this._setupBellButton();
    this._setupToolGroupingButton();
    this._setupNetworkButton();
    this._setupHelpButton();
    this._setupSettingsButton();
    this._setupOverflowButton();
    this._setupSidebarToggle();
  }

  /**
   * Setup input handler for sending messages.
   * Listen at document level since composer-box is per-tab.
   * @private
   */
  _setupInputHandler() {
    // Listen for send-message event from composer-box (bubbles up)
    /** @param {Event} event */
    const handler = (event) => {
      const detail = /** @type {any} */ (event).detail;
      this._onSendMessage(detail.message, detail.threadItemId || null, detail.messageThread || null, detail.attachments || [], detail.skills || [], detail.schedule || null, detail.reviewNotes || []);
    };

    document.addEventListener('send-message', handler);
    this._listeners.push({
      element: document,
      event: 'send-message',
      handler: handler
    });
  }

  /**
   * Setup context item action handlers.
   * Listen at document level since properties-panel is per-tab.
   * @private
   */
  _setupContextItemActions() {
    // Listen for context item actions from properties-panel (bubbles up)
    /** @param {Event} event */
    const contextItemActionHandler = (event) => {
      this._onContextItemAction(/** @type {any} */ (event).detail);
    };

    document.addEventListener('context-item-action', contextItemActionHandler);
    this._listeners.push({
      element: document,
      event: 'context-item-action',
      handler: contextItemActionHandler
    });

    // Listen for context-item-add-requested event from context panel (bubbles up)
    /** @param {Event} event */
    const contextItemAddRequestedHandler = async (event) => {
      await this._handleContextItemAddRequested(/** @type {any} */ (event).detail);
    };

    document.addEventListener('context-item-add-requested', contextItemAddRequestedHandler);
    this._listeners.push({
      element: document,
      event: 'context-item-add-requested',
      handler: contextItemAddRequestedHandler
    });

  }

  /**
   * Setup zoom in/out handlers.
   *
   * Three entry points drive the same font-size zoom:
   *   - the header bar's −/+ buttons (click),
   *   - the native View ▸ Zoom In/Out menu items, which dispatch the
   *     `juggler:zoom-in` / `juggler:zoom-out` CustomEvents (the menu owns the
   *     Cmd +/− accelerators in the desktop app), and
   *   - browser-style Cmd/Ctrl +/− keypresses, for windows with no native menu
   *     (a plain browser tab). preventDefault stops the browser's own page zoom.
   * @private
   */
  _setupZoomButtons() {
    const zoomInButton = document.getElementById('zoom-in-button');
    const zoomOutButton = document.getElementById('zoom-out-button');

    if (zoomInButton) {
      const handler = () => zoomIn();
      zoomInButton.addEventListener('click', handler);
      this._listeners.push({ element: zoomInButton, event: 'click', handler });
    }

    if (zoomOutButton) {
      const handler = () => zoomOut();
      zoomOutButton.addEventListener('click', handler);
      this._listeners.push({ element: zoomOutButton, event: 'click', handler });
    }

    const zoomInEvent = () => zoomIn();
    window.addEventListener('juggler:zoom-in', zoomInEvent);
    this._listeners.push({ element: window, event: 'juggler:zoom-in', handler: zoomInEvent });

    const zoomOutEvent = () => zoomOut();
    window.addEventListener('juggler:zoom-out', zoomOutEvent);
    this._listeners.push({ element: window, event: 'juggler:zoom-out', handler: zoomOutEvent });

    // Cmd/Ctrl +/− keypresses (for windows with no native menu — a plain browser
    // tab). Bindings + platform handling live in the KeyShortcutManager; the
    // binding's '='/'-' keys fold in the shifted '+'/'_' and layout variants, and
    // returning truthy makes the manager preventDefault the browser's page zoom.
    this._unregisterZoomIn = keyShortcutManager.register('zoom-in', () => { zoomIn(); return true; });
    this._unregisterZoomOut = keyShortcutManager.register('zoom-out', () => { zoomOut(); return true; });
    this._unregisterShowShortcuts = keyShortcutManager.register('show-shortcuts', () => {
      this._openHelp('shortcuts');
      return true;
    });
    this._unregisterOpenSettings = keyShortcutManager.register('open-settings', () => {
      openSettings();
      return true;
    });
  }

  /**
   * Setup theme button handler
   * @private
   */
  _setupThemeButton() {
    const themeButton = document.getElementById('theme-button');

    if (!themeButton) {
      console.error('[UIEventManager] Theme button not found');
      return;
    }

    // Show the theme on screen, and flip it on each click.
    this._renderThemeButton(themeButton);
    const handler = () => {
      toggleTheme();
    };
    themeButton.addEventListener('click', handler);
    this._listeners.push({
      element: themeButton,
      event: 'click',
      handler: handler
    });

    // Follow the theme rather than assume the click caused it: Settings can
    // change it, and in 'system' mode so can the OS and the native host's
    // reconciliation, which lands a frame after the click that triggered it.
    const themeHandler = () => this._renderThemeButton(themeButton);
    document.addEventListener(THEME_MODE_EVENT, themeHandler);
    this._listeners.push({ element: document, event: THEME_MODE_EVENT, handler: themeHandler });
  }

  /**
   * Paint the theme button's icon and tooltip for the theme on screen.
   * @param {HTMLElement} button - The theme button element.
   * @private
   */
  _renderThemeButton(button) {
    renderThemeButton(button);
  }

  /**
   * Setup the bell button — the header's choice of what this machine hears:
   * no sound, chimes on alerts, or a soundscape (the agents' ambient sounds,
   * with alerts as calls in it). The button shows the mode in force as its
   * glyph and opens a menu: No sound, Chimes, then Soundscapes, a row per
   * installed soundscape (the one playing checked; choosing one sets the mode
   * and the soundscape at once), ending in a row that opens the Notifications
   * settings. While the lab mutes the live soundscape, the menu says so first,
   * with Unmute. Any choice there releases the lab's mute, in
   * whichever window holds it (`requestRelease`). Backed by the per-machine
   * attention pref and re-reflected from its changed event, so Settings and the
   * bell stay in step. Choosing is a gesture, so it unlocks audio too.
   * @private
   */
  _setupBellButton() {
    const bellButton = /** @type {HTMLButtonElement|null} */ (document.getElementById('bell-button'));
    if (!bellButton) {
      console.error('[UIEventManager] Bell button not found');
      return;
    }
    bellButton.setAttribute('aria-haspopup', 'menu');
    bellButton.setAttribute('aria-expanded', 'false');
    bellButton.removeAttribute('aria-pressed');

    /** @type {HTMLElement|null} */
    let menuSurface = null;
    /** @type {(() => void)|null} */
    let release = null;
    const closeMenu = () => {
      const r = release;
      release = null;
      menuSurface = null;
      bellButton.setAttribute('aria-expanded', 'false');
      r?.();
    };

    /**
     * @param {import('../utils/attention-prefs.js').SoundMode} mode - A sound mode.
     * @returns {Element|null} The button's glyph for it.
     */
    const glyphOf = (mode) => bellButton.querySelector(`.bell-glyph[data-mode="${mode}"]`);

    /** @param {boolean} first - Whether the menu is just opening. */
    const fillMenu = (first) => {
      if (!menuSurface) return;
      const mode = getSoundMode();
      // With soundscapes to offer, the Soundscape mode is a row per soundscape:
      // choosing one is the mode with that soundscape, in one choice.
      const soundscapes = availableSoundscapes();
      const playing = mode === 'soundscape' ? resolveSoundscape(getAttentionPrefs().soundscape.key, soundscapes) : null;
      const list = modeMenuList({
        title: t('Sounds'),
        modes: soundscapes.length > 0 ? SOUND_MODES.filter((m) => m !== 'soundscape') : SOUND_MODES,
        current: mode,
        text: soundModeText,
        glyph: glyphOf,
        choose: (next) => {
          // The user's choice of what to hear wins over the lab's mute.
          liveMute().requestRelease();
          if (getSoundMode() !== next) setSoundMode(next);
          closeMenu();
        },
      });
      if (soundscapes.length > 0) {
        list.append(menuCaption(t('Soundscapes')));
        for (const choice of soundscapes) {
          const namespace = choice.extensionId ?? '@juggler/core';
          const description = choice.SoundscapeClass.MANIFEST?.description;
          const row = modeMenuRow({
            name: t(choice.name, undefined, { namespace }),
            description: description ? t(description, undefined, { namespace }) : t('Hear your agents working, with a call when one needs you'),
            checked: choice === playing,
            glyph: glyphOf('soundscape'),
            choose: () => {
              liveMute().requestRelease();
              chooseSoundscape(choice.key);
              closeMenu();
            },
          });
          row.dataset.mode = 'soundscape';
          row.dataset.soundscape = choice.key;
          list.append(row);
        }
      }
      // The live soundscape muted by the lab, here or in another window: say why,
      // and offer the way back.
      if (mode === 'soundscape' && liveMute().muted) {
        const unmute = modeMenuRow({
          name: t('Unmute'),
          description: t('Muted while the Soundscape Lab plays'),
          glyph: glyphOf('soundscape'),
          choose: () => {
            liveMute().requestRelease();
            closeMenu();
          },
        });
        unmute.classList.add('sound-menu__unmute');
        unmute.querySelector('.mode-menu__glyph')?.setAttribute('data-lab-muted', '');
        const rule = document.createElement('li');
        rule.className = 'menu-divider';
        list.insertBefore(rule, list.children[1] ?? null);
        list.insertBefore(unmute, rule);
      }
      const divider = document.createElement('li');
      divider.className = 'menu-divider';
      const settings = document.createElement('li');
      settings.className = 'menu-item';
      const name = document.createElement('span');
      name.className = 'menu-item-name';
      name.textContent = t('Sound settings…');
      settings.append(name);
      settings.addEventListener('click', (e) => {
        e.stopPropagation();
        closeMenu();
        openSettings('notifications');
      });
      list.append(divider, settings);
      applyMenuRoles(list, t('Sounds'));
      menuSurface.replaceChildren(list);
      attachMenuKeyboard(list, { close: closeMenu, autoFocus: first });
    };

    const openMenu = () => {
      closeMenu();
      const surface = document.createElement('nav');
      surface.className = 'dropdown-menu mode-menu sound-menu is-open';
      menuSurface = surface;
      fillMenu(true);
      bellButton.setAttribute('aria-expanded', 'true');
      release = presentPopup({
        surface,
        anchor: bellButton,
        id: 'sound-menu',
        onClose: closeMenu,
        align: 'right',
        gap: 6,
        insideSelectors: ['.sound-menu', bellButton],
        // Lent to the "…" popup on a narrow header, the bell opens this from
        // inside it, which must stay open under it.
        nested: 'auto',
      });
    };

    const reflect = () => {
      const mode = getSoundMode();
      // `data-mode` picks which of the button's glyphs is shown (see
      // .bell-button in app-shell.css).
      bellButton.dataset.mode = mode;
      // The Soundscape Lab, in this window or another, mutes the live soundscape.
      const labMuted = mode === 'soundscape' && liveMute().muted;
      bellButton.toggleAttribute('data-lab-muted', labMuted);
      bellButton.setAttribute('title', labMuted ? t('Your soundscape is muted while the Soundscape Lab plays') : soundModeTitle(mode));
      fillMenu(false);
    };

    const handler = (/** @type {Event} */ e) => {
      e.stopPropagation();
      if (release) closeMenu();
      else openMenu();
    };
    bellButton.addEventListener('click', handler);
    this._listeners.push({ element: bellButton, event: 'click', handler });

    // Keep in sync when the settings panel (or another window) changes the pref.
    const prefsHandler = () => reflect();
    window.addEventListener(ATTENTION_PREFS_EVENT, prefsHandler);
    this._listeners.push({ element: window, event: ATTENTION_PREFS_EVENT, handler: prefsHandler });
    this._offLabMute = liveMute().onChange(reflect);

    reflect();
  }

  /**
   * Setup the transcript-mode button — the header's choice of how much working
   * detail a transcript draws: Detailed, Grouped (runs of tool uses folded) or
   * Quiet (each turn's work folded). The button shows the mode in force as its
   * glyph and opens a menu of the three. Backed by a window pref and
   * re-reflected from the shared pref-changed event, so any other control that
   * changes it stays in sync; the open columns re-render themselves off the
   * same event (conversation-tab). The keyboard shortcut cycles the same pref.
   * @private
   */
  _setupToolGroupingButton() {
    const groupingButton = /** @type {HTMLButtonElement|null} */ (document.getElementById('tool-grouping-button'));
    if (!groupingButton) {
      console.error('[UIEventManager] Tool grouping button not found');
      return;
    }
    groupingButton.setAttribute('aria-haspopup', 'menu');
    groupingButton.setAttribute('aria-expanded', 'false');
    groupingButton.removeAttribute('aria-pressed');

    const override = () => toolGroupingOverride(this._getSession()?.getVisibleConversation?.());

    /** @type {HTMLElement|null} */
    let menuSurface = null;
    /** @type {(() => void)|null} */
    let release = null;
    const closeMenu = () => {
      const r = release;
      release = null;
      menuSurface = null;
      groupingButton.setAttribute('aria-expanded', 'false');
      r?.();
    };

    /** @param {boolean} first - Whether the menu is just opening. */
    const fillMenu = (first) => {
      if (!menuSurface) return;
      // Each row carries the mode's dynamic marking, so it is learnt beside
      // the name it stands for.
      const list = modeMenuList({
        title: t('Transcript detail'),
        modes: TRANSCRIPT_MODES,
        current: transcriptModePref(),
        text: transcriptModeText,
        glyph: (mode) => groupingButton.querySelector(`.tool-grouping-glyph[data-mode="${mode}"]`),
        choose: (mode) => {
          if (transcriptModePref() !== mode) {
            void setTranscriptMode(mode);
            recordUsage('transcript:mode');
          }
          closeMenu();
        },
      });
      applyMenuRoles(list, t('Transcript detail'));
      menuSurface.replaceChildren(list);
      attachMenuKeyboard(list, { close: closeMenu, autoFocus: first });
    };

    const openMenu = () => {
      if (groupingButton.disabled) return;
      closeMenu();
      const surface = document.createElement('nav');
      surface.className = 'dropdown-menu mode-menu tool-grouping-menu is-open';
      menuSurface = surface;
      fillMenu(true);
      groupingButton.setAttribute('aria-expanded', 'true');
      release = presentPopup({
        surface,
        anchor: groupingButton,
        id: 'tool-grouping-menu',
        onClose: closeMenu,
        align: 'right',
        gap: 6,
        insideSelectors: ['.tool-grouping-menu', groupingButton],
      });
    };

    const reflect = () => {
      // The conversation in view may decide the mode through its strategy
      // (MANIFEST.ui.toolGrouping): the button then shows that mode, and is
      // disabled with a tooltip saying why, rather than offering a choice it
      // cannot make.
      const imposed = override();
      const mode = imposed ?? transcriptModePref();
      // `data-mode` picks which of the button's glyphs is shown (see
      // .tool-grouping-button in app-shell.css): each depicts the transcript as
      // it is drawn in that mode.
      groupingButton.dataset.mode = mode;
      groupingButton.setAttribute('title', imposed
        ? t("This conversation's strategy shows its transcript {mode, select, grouped {grouped} quiet {quietly} other {in detail}}", { mode: imposed })
        : toolGroupingTitle(mode));
      groupingButton.disabled = imposed !== null;
      if (imposed) closeMenu();
      else fillMenu(false);
    };

    const handler = (/** @type {Event} */ e) => {
      e.stopPropagation();
      if (release) closeMenu();
      else openMenu();
    };
    groupingButton.addEventListener('click', handler);
    this._listeners.push({ element: groupingButton, event: 'click', handler });

    const prefsHandler = () => reflect();
    this._reflectToolGrouping = reflect;
    window.addEventListener(TOOL_GROUPING_EVENT, prefsHandler);
    this._listeners.push({ element: window, event: TOOL_GROUPING_EVENT, handler: prefsHandler });
    window.addEventListener(TOOL_GROUPING_SCOPE_EVENT, prefsHandler);
    this._listeners.push({ element: window, event: TOOL_GROUPING_SCOPE_EVENT, handler: prefsHandler });

    // The shortcut is the button's other route, so it stands down whenever the
    // button is disabled: changing the preference behind a conversation whose
    // strategy decides would change nothing here and re-fold every other tab.
    this._unregisterToolGrouping = keyShortcutManager.register('toggle-tool-grouping', () => {
      if (override()) return true;
      cycleTranscriptMode();
      return true;
    });

    reflect();
  }

  /**
   * Setup network button handler
   * @private
   */
  _setupNetworkButton() {
    const networkButton = document.getElementById('network-button');

    if (!networkButton) {
      console.error('[UIEventManager] Network button not found');
      return;
    }

    // Open settings panel with connectivity tab when clicked
    const handler = () => {
      openSettings('connectivity');
    };
    networkButton.addEventListener('click', handler);
    this._listeners.push({
      element: networkButton,
      event: 'click',
      handler: handler
    });
  }

  /**
   * Open the Help pin: revealed where the reader left it, or moved to `topic`.
   * With the guide's extension disabled there is no such pin, and the
   * keyboard shortcuts in Settings are the help there is.
   * @param {string} [topic] - A Help topic id.
   * @returns {void}
   */
  _openHelp(topic) {
    if (!pinboardItemRegistry.getType('help')) {
      openSettings('shortcuts');
      return;
    }
    void pinboardView.add('help', topic ? { topic } : {}, { asUse: false });
  }

  /**
   * Setup help button handler — reveals the Help pin, the guide to the app,
   * where the reader left it (a new one opens on its home page).
   * @private
   */
  _setupHelpButton() {
    const helpButton = document.getElementById('help-button');

    if (!helpButton) {
      console.error('[UIEventManager] Help button not found');
      return;
    }

    const handler = () => this._openHelp();
    helpButton.addEventListener('click', handler);
    this._listeners.push({
      element: helpButton,
      event: 'click',
      handler: handler
    });
  }

  /**
   * Setup settings button handler
   * @private
   */
  _setupSettingsButton() {
    const settingsButton = document.getElementById('settings-button');

    if (!settingsButton) {
      console.error('[UIEventManager] Settings button not found');
      return;
    }

    // Open settings panel when clicked
    const handler = () => {
      openSettings();
    };
    settingsButton.addEventListener('click', handler);
    this._listeners.push({
      element: settingsButton,
      event: 'click',
      handler: handler
    });
  }

  /**
   * Setup the "…" overflow button, which CSS shows when the header is too
   * narrow for every control, and always in a Windows or Linux desktop window,
   * where it is the app menu. Its popup holds the controls the row folded
   * away, and the app menu's rows (utils/header-overflow-items.js).
   * @private
   */
  _setupOverflowButton() {
    const overflowButton = document.getElementById('header-overflow-button');
    if (!overflowButton) {
      console.error('[UIEventManager] Overflow button not found');
      return;
    }
    this._overflowMenu = setupHeaderOverflowMenu(overflowButton, headerOverflowItems(), {
      controls: () => foldedControls(),
    });
    // Ctrl+Shift+Q quits from a Windows or Linux desktop window, the keyboard
    // half of the app menu's Exit. Anywhere else the chord is left alone.
    this._unregisterQuit = keyShortcutManager.register('quit', () => {
      if (!appMenuPlatform()) return false;
      postWindowControl('quit');
      return true;
    });
  }

  /**
   * Setup the conversation-sidebar drawer toggle (narrow viewports only).
   *
   * On wide screens the sidebar is a static column and the hamburger button
   * is CSS-hidden, so this is inert there. On narrow screens the sidebar
   * becomes an off-canvas drawer driven entirely by the `sidebar-open` class
   * on <body>: the hamburger toggles it, and the backdrop, a swipe, Escape, the
   * Back button and selecting a conversation close it. Pure ephemeral view
   * state — no domain/Yjs state.
   * @private
   */
  _setupSidebarToggle() {
    const toggleButton = document.getElementById('sidebar-toggle-button');
    const backdrop = document.getElementById('sidebar-backdrop');
    const sidebar = document.getElementById('conversation-bar');

    /** @param {boolean} open */
    const setOpen = (open) => {
      document.body.classList.toggle('sidebar-open', open);
      toggleButton?.setAttribute('aria-expanded', open ? 'true' : 'false');
      // The open drawer is one of the overlays a phone puts over the page, so it
      // holds a popup token for as long as it is up. That is what makes the
      // mobile/browser Back button dismiss it instead of navigating away from
      // the conversation, and what gives it its Escape — both route through
      // popup-manager's closeAllPopups, which calls the handler below. It is
      // transient: a window-level key (⌘K, a session's number) goes on past it,
      // and closes it behind.
      //
      // Releasing before re-taking keeps this at one token even if the drawer is
      // set to a state it already holds; the single sentinel history entry
      // survives that swap, since its retraction is deferred a macrotask and
      // re-checks whether anything is open.
      this._releaseSidebarPopup?.();
      this._releaseSidebarPopup = open ? markPopupOpen(close, { kind: 'transient' }) : null;
    };
    const isOpen = () => document.body.classList.contains('sidebar-open');
    const close = () => setOpen(false);

    if (toggleButton) {
      const handler = () => setOpen(!isOpen());
      toggleButton.addEventListener('click', handler);
      this._listeners.push({ element: toggleButton, event: 'click', handler });
    }

    if (backdrop) {
      backdrop.addEventListener('click', close);
      this._listeners.push({ element: backdrop, event: 'click', handler: close });
    }

    // Selecting a conversation inside the drawer should dismiss it, just like a
    // tap on the backdrop. But any tap that enters inline rename must keep the
    // drawer OPEN: the rename editor is a body-level overlay anchored to the
    // tab's on-screen rect, so closing the drawer slides that tab off-canvas and
    // the overlay lands clipped at the viewport edge (and tearing the editor down
    // with the drawer would make rename impossible). Two taps enter rename:
    // tapping the ALREADY-active tab's name, and creating a conversation ("+")
    // while auto-naming is OFF. With auto-naming ON the "+" opens no editor — it
    // names the tab "Untitled N" and focuses the composer — so the drawer must
    // get out of the way, otherwise it covers the composer it just focused. So
    // only dismiss on a tap that leaves nothing to edit here: a tab other than
    // the active one's name, or a "+" that won't prompt for a name.
    //
    // CAPTURE PHASE is load-bearing: the tab's own bubble-phase click handler
    // calls switchConversation(), which synchronously notifies the bar and
    // re-renders, flipping `.active` onto the tapped tab. A bubble-phase listener
    // here would therefore always see the tapped tab as already-active and never
    // close. Running in capture, before that switch, lets `.active` still report
    // the pre-tap state the logic below assumes.
    if (sidebar) {
      /** @param {Event} e */
      const handler = (e) => {
        if (!isOpen()) return;
        const target = /** @type {HTMLElement|null} */ (e.target);
        if (target?.closest('.inline-rename')) return;
        if (target?.closest('.conversation-add-item')) {
          if (isAutoNameEnabled()) close();
          return;
        }
        const tab = target?.closest('.conversation-bar-tab');
        const renames = tab?.getAttribute('aria-current') === 'true' && !!target?.closest('.conversation-bar-tab-name');
        if (tab && !renames) close();
      };
      sidebar.addEventListener('click', handler, true);
      this._listeners.push({ element: sidebar, event: 'click', handler, options: true });
      this._setupSidebarSwipe(sidebar, isOpen, close);
    }
  }

  /**
   * Swipe the drawer away — a leftward drag anywhere on it.
   *
   * The gesture itself is `attachSwipeDismiss`, shared with the pinboard panel
   * and the phone bottom sheet, so the surfaces a phone puts over the page all
   * go away the same way. What is local to the drawer is what it concedes.
   *
   * A vertical drag is the tab list scrolling and must stay the browser's, which
   * the axis claim leaves alone — and is also why the drawer declares
   * `touch-action: pan-y` rather than `none`. Drags starting on the resize grip
   * or the rename editor belong to those. A tab or a workspace box lifted for a
   * reorder by a held finger (utils/reorder-drag.js) owns the pointer from the
   * lift, so the swipe stands aside while one is lifted — asked again when the
   * swipe would claim, which is after any lift. A press that has not lifted is
   * still the drawer's to swipe: it moves past the hold's tolerance before the
   * swipe's slop, and lets go as it does. Nothing inside the bar
   * scrolls horizontally, and `pan-y` forbids a horizontal pan in any case, so
   * there is no scroller here to hand the gesture to.
   *
   * Drawer mode only: on a wide viewport the bar is a static column
   * (`position: relative`), with nothing to slide out of the way.
   * @param {HTMLElement} sidebar - The conversation-bar element.
   * @param {() => boolean} isOpen - Whether the drawer is currently open.
   * @param {() => void} close - Closes the drawer.
   * @private
   */
  _setupSidebarSwipe(sidebar, isOpen, close) {
    this._detachSidebarSwipe = attachSwipeDismiss(sidebar, {
      direction: 'left',
      thresholdPx: 60,
      isActive: () => isOpen() && window.getComputedStyle(sidebar).position === 'absolute'
        && !holdLifted(),
      exclude: 'col-resize-handle, .inline-rename',
      onDismiss: close,
    });
  }

  /**
   * Handle context item add requested event
   * @param {{button: HTMLElement, threadItemId?: string|null}} detail - Event detail
   * @private
   */
  async _handleContextItemAddRequested(detail) {
    const { button, threadItemId } = detail;

    // Remove any existing dropdown
    const existingDropdown = document.querySelector('.context-item-add-dropdown');
    if (existingDropdown) {
      existingDropdown.remove();
      button?.setAttribute('aria-expanded', 'false');
      return;
    }

    // CRITICAL: Validate button element exists and has valid dimensions
    // This prevents the bug where document.getElementById() returns a button from a hidden tab
    if (!button) {
      console.error('[UIEventManager] context-item-add-requested event missing button element');
      return;
    }

    const buttonRect = button.getBoundingClientRect();
    if (buttonRect.width === 0 || buttonRect.height === 0) {
      console.error('[UIEventManager] Button has zero dimensions - likely from hidden tab', button);
      return;
    }

    // Create dropdown menu
    const dropdown = document.createElement('nav');
    dropdown.className = 'dropdown-menu context-item-add-dropdown is-open';

    // presentPopup (wired at the end of this method) returns the single
    // teardown; `close` runs it from every dismissal path (selection, outside
    // click, Escape). Declared up front so the item handlers below can call it.
    /** @type {(() => void)|null} */
    let release = null;
    const close = () => {
      button.setAttribute('aria-expanded', 'false');
      if (release) { release(); release = null; }
    };

    // No heading: the button that opened it already says what the menu is for,
    // so every row is a choice.
    const menu = document.createElement('menu');

    // "AI assistant files" special action, offered once the conversation is
    // bound. Before that it is both redundant and wrong: the assistant files are
    // already there, built for the tree the conversation works in, while this
    // pass would read the project — and then stand in the way of the real ones, because the
    // insert-time dedup matches on path and would reuse what it had added.
    const visible = this._getSession()?.getVisibleConversation?.();
    if (visible?.awaitingSetup !== true) {
      const aiFilesItem = document.createElement('li');
      aiFilesItem.className = 'menu-item';
      aiFilesItem.textContent = t('AI assistant files');
      aiFilesItem.addEventListener('click', async () => {
        await this._addAIAssistantFiles(threadItemId);
        close();
      });
      menu.appendChild(aiFilesItem);
    }

    // Get all user-addable context items
    const contextItemRegistry = (await import('../registries/context-item-registry.js')).default;
    const allItemTypeIds = contextItemRegistry.getIds();

    for (const itemTypeId of allItemTypeIds) {
      const ItemClass = contextItemRegistry.get(itemTypeId);
      if (ItemClass && ItemClass.MANIFEST && ItemClass.MANIFEST.userAddable === true) {
        const manifest = ItemClass.MANIFEST;

        const item = document.createElement('li');
        item.className = 'menu-item';
        item.textContent = capabilityLabel(manifest.name, itemTypeId, contextItemRegistry);

        item.addEventListener('click', async () => {
          // Get session and conversation
          const session = this._getSession();
          if (!session) {
            console.error('[UIEventManager] Cannot add context item: no session');
            close();
            return;
          }

          const conversation = session.getVisibleConversation();
          if (!conversation) {
            console.error('[UIEventManager] Cannot add context item: no visible conversation');
            close();
            return;
          }

          // If the item class requires upfront user input, collect it now
          let params = {};
          if (typeof /** @type {any} */ (ItemClass).showAddDialog === 'function') {
            params = await /** @type {any} */ (ItemClass).showAddDialog({
              startDir: conversation.workspaceRoot,
              localTree: conversation.workspaceHostsLocalProviders,
            });
            if (params === null) {
              close();
              return;
            }
          }

          // Create context item in the thread the footer belongs to
          const messageThread = threadItemId
            ? conversation.resolveMessageThread(threadItemId)
            : conversation.rootMessageThread;
          try {
            await messageThread.executeContextItem(itemTypeId, params);
          } catch (err) {
            console.error(`[UIEventManager] Error adding context item:`, err);
          }

          close();
        });

        menu.appendChild(item);
      }
    }

    applyMenuRoles(menu, t('Add context item'));
    dropdown.appendChild(menu);

    // presentPopup owns body-append, dismissal wiring (outside-click via
    // insideSelectors + Escape + mutual exclusion), the reposition observer,
    // and the anchored-vs-sheet decision. Its release is the single teardown.
    release = presentPopup({
      surface: dropdown,
      anchor: button,
      id: 'context-item-add-dropdown',
      onClose: close,
      insideSelectors: ['.context-item-add-dropdown'],
    });
    attachMenuKeyboard(menu, { close });
    button.setAttribute('aria-expanded', 'true');
  }

  /**
   * Detect and add AI assistant files (CLAUDE.md, .cursorrules, etc.)
   * @param {string|null} [threadItemId] - Target thread; null means root thread
   * @private
   * @async
   */
  async _addAIAssistantFiles(threadItemId = null) {
    const session = this._getSession();
    if (!session) {
      console.error('[UIEventManager] Cannot add AI files: no session');
      return;
    }

    const conversation = session.getVisibleConversation();
    if (!conversation) {
      console.error('[UIEventManager] Cannot add AI files: no visible conversation');
      return;
    }

    const messageThread = threadItemId
      ? conversation.resolveMessageThread(threadItemId)
      : conversation.rootMessageThread;
    // Asked for by name, so every file, whatever the strategy leaves out.
    const { assistantFiles: addedCount } = await session.seedConversationAutoItems(conversation, messageThread, { allInstructions: true });
    // A bound conversation is seeded with these files already, so a click that
    // adds nothing is the common case — and without a word it reads as a dead
    // menu item.
    uiPort()?.notice(addedCount === 0
      ? t('No assistant files to add — they are already in context, or this project has none.')
      : t('{count, plural, one {Added {count} assistant file to context.} other {Added {count} assistant files to context.}}', { count: addedCount }));
  }

  /**
   * The current session, or null before one is set. Populated via setSession()
   * (called by JugglerApp once the session exists).
   * @returns {import('../model/session.js').default|null} Session instance or null if not set
   * @private
   */
  _getSession() {
    return this._session || null;
  }

  /**
   * Set session reference for event handlers
   * @param {import('../model/session.js').default} session - Session instance
   */
  setSession(session) {
    this._session = session;
    // The grouping toggle follows the conversation in view, which may force it.
    this._unsubscribeSwitch?.();
    this._unsubscribeSwitch = session?.subscribe?.((/** @type {any} */ event) => {
      if (event.type === 'conversation:switched') this._reflectToolGrouping?.();
    }) ?? null;
    this._reflectToolGrouping?.();
  }

  /**
   * Remove all event listeners for cleanup
   */
  destroy() {
    for (const listener of this._listeners) {
      listener.element.removeEventListener(
        listener.event,
        /** @type {EventListenerOrEventListenerObject} */(listener.handler),
        listener.options
      );
    }
    this._listeners = [];
    this._offLabMute?.();
    this._unregisterZoomIn?.();
    this._unregisterZoomOut?.();
    this._unregisterShowShortcuts?.();
    this._unregisterOpenSettings?.();
    this._unregisterToolGrouping?.();
    this._unsubscribeSwitch?.();
    this._unsubscribeSwitch = null;
    this._reflectToolGrouping = null;
    this._unregisterQuit?.();
    this._overflowMenu?.dispose();
    this._overflowMenu = null;
    this._detachSidebarSwipe?.();
    this._detachSidebarSwipe = null;
    this._releaseSidebarPopup?.();
    this._releaseSidebarPopup = null;
  }
}

export default UIEventManager;
